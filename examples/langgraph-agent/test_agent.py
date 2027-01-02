"""Run with unittest from the repo root after installing the adapter and requirements."""

import asyncio
import json
import secrets
import unittest
from pathlib import Path

from agent import application, graph_for
from aiohttp import ClientSession, web
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage


class TurnTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.entered = asyncio.Event()
        self.cancelled = asyncio.Event()
        self.lookups = 0

        async def lookup():
            self.lookups += 1
            if self.lookups == 1:
                self.entered.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    self.cancelled.set()
                    raise
            return "12:15"

        self.graph = graph_for(lookup)
        self.token = secrets.token_urlsafe()
        await self.start_server()

    async def start_server(self, limit=5):
        app = application(self.token, self.graph, heartbeat=0.05, limit=limit)
        runner = web.AppRunner(app, handler_cancellation=True)
        await runner.setup()
        self.addAsyncCleanup(runner.cleanup)
        await web.TCPSite(runner, "127.0.0.1", 0).start()
        self.url = f"http://127.0.0.1:{runner.addresses[0][1]}/cord/turns"
        self.client = ClientSession()
        self.addAsyncCleanup(self.client.close)

    async def send(self, key, text="Next train?", session="session", token=None):
        now = "2026-12-01T00:00:00.000Z"
        return await asyncio.wait_for(
            self.client.post(
                self.url,
                json={
                    "protocol": "cord-rest/1",
                    "turn_id": key,
                    "call_id": "call",
                    "session_id": session,
                    "text": text,
                    "started_at": now,
                    "committed_at": now,
                },
                headers={
                    "Authorization": "Bearer " + (token or self.token),
                    "Idempotency-Key": key,
                },
            ),
            4,
        )

    async def test_cancel_inside_lookup_then_repair_before_next_message(self):
        self.assertEqual((await self.send("A", token="wrong")).status, 401)
        response = await self.send("A")
        await asyncio.wait_for(self.entered.wait(), 3)
        await asyncio.wait_for(response.content.readuntil(b": hb\n\n"), 2)
        response.close()
        await asyncio.wait_for(self.cancelled.wait(), 3)
        self.assertEqual((await self.send("A")).status, 409)
        async with await self.send("B", "Hello") as reply:
            self.assertIn('"completed"', await reply.text())
        state = await self.graph.aget_state({"configurable": {"thread_id": "session"}})
        question, call, result, followup, answer = state.values["messages"]
        self.assertIsInstance(question, HumanMessage)
        self.assertIsInstance(call, AIMessage)
        self.assertIsInstance(result, ToolMessage)
        self.assertEqual(result.tool_call_id, call.tool_calls[0]["id"])
        self.assertEqual(result.status, "error")
        self.assertEqual(followup.content, "Hello")
        self.assertIsInstance(answer, AIMessage)
        self.assertEqual(self.lookups, 1)

    async def test_timeout_cancels_tool_and_sends_one_terminal_event(self):
        await self.start_server(limit=0.5)
        async with await self.send("limit") as response:
            lines = (await asyncio.wait_for(response.text(), 3)).splitlines()
        self.assertTrue(self.cancelled.is_set())
        frames = [json.loads(f[6:]) for f in lines if f.startswith("data: ")]
        self.assertEqual(
            [f["type"] for f in frames], ["run.started", "activity", "done"]
        )
        self.assertEqual(frames[-1]["status"], "failed")
        self.assertEqual([f["seq"] for f in frames], [0, 1, 2])

    async def test_history_stays_in_its_session(self):
        async with await self.send("A", "Hello") as reply:
            await reply.read()
        async with await self.send("B", "Say that again", "other") as reply:
            frames = (await reply.text()).splitlines()
        text = "".join(
            json.loads(f[6:]).get("delta", "") for f in frames if f.startswith("data: ")
        )
        self.assertEqual(text, "I haven't answered yet.")
        self.assertEqual(self.lookups, 0)

    async def test_adapter_interrupt_and_follow_up(self):
        child = await asyncio.create_subprocess_exec(
            "node",
            "--import",
            "tsx",
            str(Path(__file__).with_name("client.mjs")),
            cwd=Path(__file__).resolve().parents[2],
            stdin=asyncio.subprocess.PIPE,
        )
        try:
            config = json.dumps({"url": self.url, "token": self.token}).encode()
            await asyncio.wait_for(child.communicate(config), 20)
        finally:
            if child.returncode is None:
                child.kill()
                await child.wait()
        self.assertEqual(child.returncode, 0)
        self.assertTrue(self.cancelled.is_set())
        self.assertEqual(self.lookups, 2)
