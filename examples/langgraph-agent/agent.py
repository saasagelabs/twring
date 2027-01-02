"""Single-user cord-rest/1 example. Python 3.12, no model account required."""

import asyncio
import json
import os
import secrets
from contextlib import aclosing
from uuid import uuid4

from aiohttp import web
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.config import get_stream_writer
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition


class TrainModel(BaseChatModel):
    """A scripted chat model that requests one read-only tool or answers directly."""

    @property
    def _llm_type(self):
        return "scripted-train"

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        last = messages[-1]
        if isinstance(last, ToolMessage):
            answer = AIMessage(content=f"The next train leaves at {last.content}.")
        elif "again" in last.text.lower():
            previous = next(
                (
                    m.text
                    for m in reversed(messages)
                    if isinstance(m, AIMessage) and m.text
                ),
                "I haven't answered yet.",
            )
            answer = AIMessage(content=previous)
        elif "train" in last.text.lower():
            answer = AIMessage(
                content="",
                tool_calls=[{"name": "timetable", "args": {}, "id": uuid4().hex}],
            )
        else:
            answer = AIMessage(content="Hello! Ask me when the next train leaves.")
        return ChatResult(generations=[ChatGeneration(message=answer)])

    def _stream(self, messages, stop=None, run_manager=None, **kwargs):
        answer = self._generate(messages).generations[0].message
        if answer.tool_calls:
            yield ChatGenerationChunk(
                message=AIMessageChunk(content="", tool_calls=answer.tool_calls)
            )
        else:
            for i, word in enumerate(answer.text.split()):
                yield ChatGenerationChunk(
                    message=AIMessageChunk(content=(" " if i else "") + word)
                )


async def departure():
    return "12:15"


def graph_for(lookup=departure):
    @tool
    async def timetable() -> str:
        """Check the departure time of the next train."""
        get_stream_writer()({"label": "Checking the timetable", "kind": "searching"})
        return await lookup()

    model = TrainModel()

    async def respond(state: MessagesState):
        return {"messages": [await model.ainvoke(state["messages"])]}

    graph = StateGraph(MessagesState)
    graph.add_node("model", respond)
    graph.add_node("tools", ToolNode([timetable], handle_tool_errors=False))
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", tools_condition)
    graph.add_edge("tools", "model")
    return graph.compile(checkpointer=InMemorySaver())


async def stream(graph, session_id, question, send):
    await send("run.started", {})
    config = {"configurable": {"thread_id": session_id}}
    state = await graph.aget_state(config)
    history = state.values.get("messages", [])
    incoming = []
    # A disconnect can leave the model's call in the checkpoint with no result.
    # Close it before the new human message, without replaying the lookup.
    if history and isinstance(history[-1], AIMessage):
        for call in history[-1].tool_calls:
            incoming.append(
                ToolMessage(
                    content="Lookup interrupted.",
                    status="error",
                    tool_call_id=call["id"],
                )
            )
    incoming.append(HumanMessage(content=question))
    started = False
    chunks = graph.astream(
        {"messages": incoming},
        config,
        stream_mode=["custom", "messages"],
        version="v2",
        durability="sync",
    )
    async with aclosing(chunks):
        async for chunk in chunks:
            if chunk["type"] == "custom":
                await send("activity", chunk["data"])
            elif chunk["type"] == "messages":
                message, meta = chunk["data"]
                if (
                    meta["langgraph_node"] != "model"
                    or not isinstance(message, AIMessage)
                    or not message.text
                ):
                    continue
                if not started:
                    await send("text.start", {"message_id": "answer"})
                    started = True
                await send(
                    "text.delta", {"message_id": "answer", "delta": message.text}
                )
    if not started:
        raise ValueError("empty model stream")
    await send("text.end", {"message_id": "answer"})


def valid(data):
    if not isinstance(data, dict) or data.get("protocol") != "cord-rest/1":
        return False
    limits = {
        "turn_id": 128,
        "call_id": 128,
        "session_id": 128,
        "text": 8192,
        "started_at": 64,
        "committed_at": 64,
    }
    for field, limit in limits.items():
        value = data.get(field)
        if not isinstance(value, str) or (field.endswith("_id") and not value):
            return False
        if len(value.encode("utf-16-le")) > limit * 2:
            return False
    return data.get("surface", "call") in ("text", "call") and not data.get(
        "attachments"
    )


def application(token, graph, *, heartbeat=10, limit=120):
    if not token or not token.isascii():
        raise ValueError("Set a private ASCII token")
    sessions = {}
    accepted = set()

    async def handle(request):
        auth = request.headers.get("Authorization", "")
        if not auth.isascii() or not secrets.compare_digest(auth, "Bearer " + token):
            raise web.HTTPUnauthorized()
        if request.content_type != "application/json":
            raise web.HTTPUnsupportedMediaType()
        try:
            data = await request.json()
            if (
                not valid(data)
                or request.headers.get("Idempotency-Key") != data["turn_id"]
            ):
                raise web.HTTPBadRequest()
        except (ValueError, UnicodeError, RecursionError) as exc:
            raise web.HTTPBadRequest() from exc
        key = data["turn_id"]
        # This example has a single principal and a single event loop.
        if key in accepted:
            raise web.HTTPConflict()
        if len(accepted) >= 4096:
            raise web.HTTPServiceUnavailable()
        accepted.add(key)
        reply = web.StreamResponse(
            headers={
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-store",
                "X-Accel-Buffering": "no",
            }
        )

        stream_id = uuid4().hex
        sequence = 0

        async def send(kind, body):
            nonlocal sequence
            event_id = f"{stream_id}_{sequence}"
            frame = dict(
                type=kind, turn_id=key, event_id=event_id, seq=sequence, **body
            )
            await reply.write(
                f"event: {kind}\nid: {event_id}\ndata: {json.dumps(frame)}\n\n".encode()
            )
            sequence += 1

        async def keep_alive():
            while True:
                await asyncio.sleep(heartbeat)
                await reply.write(b": hb\n\n")

        await reply.prepare(request)
        session = data["session_id"]
        try:
            async with asyncio.timeout(limit), asyncio.TaskGroup() as tasks:
                pulse = tasks.create_task(keep_alive())
                try:
                    # A new request can arrive while the previous one is unwinding.
                    async with sessions.setdefault(session, asyncio.Lock()):
                        await stream(graph, session, data["text"], send)
                finally:
                    pulse.cancel()
        except (TimeoutError, ExceptionGroup):
            # Keep provider errors and conversation content off the wire.
            await send("done", {"status": "failed"})
        else:
            await send("done", {"status": "completed"})
        return reply

    app = web.Application(client_max_size=65536)
    app.router.add_post("/cord/turns", handle)
    return app


if __name__ == "__main__":
    web.run_app(
        application(os.environ["VOICE_TOKEN"], graph_for()),
        host="127.0.0.1",
        port=8789,
        handler_cancellation=True,
        access_log=None,
    )
