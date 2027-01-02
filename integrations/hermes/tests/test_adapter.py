"""The adapter inside real Hermes, against a fake Twring server on a local WebSocket.

Needs Hermes installed (run with Hermes's own Python); skipped elsewhere.
"""

import asyncio
import concurrent.futures
import contextlib
import importlib.util
import itertools
import json
from types import SimpleNamespace

import httpx
import pytest

pytest.importorskip("gateway.platforms.base")

from gateway.config import PlatformConfig  # noqa: E402
from gateway.platforms.base import ExecApprovalPrompt  # noqa: E402
from gateway.platforms.event import ProcessingOutcome  # noqa: E402
from websockets.asyncio.server import serve  # noqa: E402

import adapter as twring  # noqa: E402
import twring_calls  # noqa: E402
from twring_link import Posted  # noqa: E402

TOKEN = "cct_" + "e" * 43
MESSAGE_ID = "msg_" + "a2b3c4d5e6" * 2


@pytest.fixture(autouse=True)
def twring_platform_registered(monkeypatch):
    """Hermes accepts `Platform("twring")` once the plugin has registered it; registration itself
    is covered by `hermes plugins validate`, so the adapter tests only need the name known."""
    from gateway.platform_registry import platform_registry

    real = platform_registry.is_registered
    monkeypatch.setattr(platform_registry, "is_registered", lambda name: name == "twring" or real(name))


def load_again(name):
    """A second copy of one of the plugin's modules under its own name, as a reload in Hermes makes."""
    spec = importlib.util.find_spec(name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeTwring:
    """Plays the Twring server's side of `cord-relay/1`."""

    def __init__(self, features=None):
        self.ready = {"features": features} if features is not None else {}
        self.received: list[dict] = []
        self.auth: list[str] = []
        self.socket = None
        self.connected = asyncio.Event()
        self.close_with: int | None = None

    async def handler(self, ws):
        self.auth.append(ws.request.headers.get("Authorization"))
        hello = json.loads(await ws.recv())
        self.received.append(hello)
        if self.close_with is not None:
            await ws.close(code=self.close_with)
            return
        await ws.send(json.dumps({"type": "connector.ready", "protocol": "cord-relay/1", "connector_id": "con_1", "name": "vps", **self.ready}))
        self.socket = ws
        self.connected.set()
        async for raw in ws:
            self.received.append(json.loads(raw))

    async def send(self, frame):
        await self.socket.send(json.dumps(frame))

    async def agent(self, frame):
        await self.send({"type": "channel.message", "channel": "ch_1", "message": frame})

    def agent_frames(self):
        return [f["message"] for f in self.received if f.get("type") == "channel.message"]

    async def wait_for(self, predicate, timeout=10.0):
        async def poll():
            while not any(predicate(m) for m in self.agent_frames()):
                await asyncio.sleep(0.02)

        await asyncio.wait_for(poll(), timeout)


class Store:
    """Hermes's session store, as far as TASKS_NOTE reads it."""

    def __init__(self, session, prompt):
        self.session, self.prompts, self._db = session, {session: prompt}, self

    def peek_session_id(self, key):
        assert key == "agent:main:twring:dm:owner"
        return self.session

    def get_session(self, session):
        return {"system_prompt": self.prompts[session]} if session in self.prompts else None


@pytest.fixture
def server_features(request):
    """What the server says it can do; an older one says nothing."""
    return getattr(request, "param", None)


@pytest.fixture
async def linked(monkeypatch, server_features):
    fake = FakeTwring(server_features)
    async with serve(fake.handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        monkeypatch.setenv("TWRING_TOKEN", TOKEN)
        monkeypatch.setenv("TWRING_SERVER", f"http://127.0.0.1:{port}")
        adapter = twring.TwringAdapter(PlatformConfig(enabled=True, extra={}))
        events = []

        async def capture(event):
            events.append(event)

        monkeypatch.setattr(adapter, "handle_message", capture)
        monkeypatch.setattr(adapter, "_message_handler", capture)  # the gateway attaches one in real runs
        # Its conversation knows the work list; the TASKS_NOTE tests give it other stores.
        adapter.set_session_store(Store("s", twring.CALL_HINT))
        monkeypatch.setattr(adapter, "_acquire_platform_lock", lambda *a, **k: True)
        monkeypatch.setattr(adapter, "_release_platform_lock", lambda *a, **k: None)
        assert await adapter.connect()
        await fake.connected.wait()
        await fake.send({"type": "channel.open", "channel": "ch_1", "agent": "hermes"})
        await fake.agent({"type": "session.hello", "protocol": "cord-agent/1", "session_id": "s1", "call_id": "c1", "capabilities_requested": []})
        await fake.wait_for(lambda m: m["type"] == "session.ready")
        yield adapter, fake, events
        await adapter.disconnect()


async def turn(fake, events, text="Hello", surface=None, turn_id="t1", **more):
    frame = {"type": "user.turn", "session_id": "s1", "turn_id": turn_id, "text": text, "started_at": "x", "committed_at": "x", **more}
    if surface:
        frame["surface"] = surface
    await fake.agent(frame)
    for _ in range(100):
        if any(e.message_id == f"ch_1/{turn_id}" for e in events):
            return next(e for e in events if e.message_id == f"ch_1/{turn_id}")
        await asyncio.sleep(0.02)
    raise AssertionError("turn never reached Hermes")


async def test_link_says_hello_with_the_token_in_a_header(linked):
    adapter, fake, _ = linked
    assert fake.auth == [f"Bearer {TOKEN}"]
    assert fake.received[0]["type"] == "connector.hello"
    assert fake.received[0]["agents"][0]["id"] == "hermes"
    assert adapter.is_connected


async def test_a_spoken_turn_streams_hermes_reply_and_ends_the_turn(linked):
    adapter, fake, events = linked
    event = await turn(fake, events, "How's the build?")
    assert event.text == "How's the build?"
    await adapter.on_processing_start(event)
    await adapter.send_draft("owner", 1, "It passed")
    await adapter.send_draft("owner", 1, "It passed, all green.")
    await adapter.send("owner", "It passed, all green.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    await fake.wait_for(lambda m: m["type"] == "done")
    frames = [m for m in fake.agent_frames() if m.get("turn_id") == "t1"]
    assert [m["type"] for m in frames] == ["text.start", "text.delta", "text.delta", "text.end", "done"]
    assert "".join(m.get("delta", "") for m in frames) == "It passed, all green."
    assert frames[-1]["status"] == "completed"


async def test_a_typed_turn_is_tagged_so_hermes_answers_in_writing(linked):
    _, fake, events = linked
    event = await turn(fake, events, "List my repos", surface="text", turn_id="t2")
    assert event.text == "[Twring message]\nList my repos"


async def test_a_conversation_is_told_once_about_files_and_only_when_the_owner_turned_them_on(linked, monkeypatch):
    _, fake, events = linked
    before = await turn(fake, events, "Zero", surface="text", turn_id="t0")
    assert before.text == "[Twring message]\nZero"
    monkeypatch.setenv("TWRING_SEND_FILES", "true")
    spoken = await turn(fake, events, "Hello", turn_id="t1")
    command = await turn(fake, events, "/status", surface="text", turn_id="t2")
    first = await turn(fake, events, "One", surface="text", turn_id="t3")
    second = await turn(fake, events, "Two", surface="text", turn_id="t4")
    assert (spoken.text, command.text) == ("Hello", "/status")
    assert first.text.startswith("[Twring message]\nOne\n") and "MEDIA:<absolute path>" in first.text
    assert second.text == "[Twring message]\nTwo"


async def test_a_ping_gets_a_pong(linked):
    _, fake, _ = linked
    await fake.agent({"type": "ping", "id": "p1"})
    await fake.wait_for(lambda m: m == {"type": "pong", "id": "p1"})


async def test_an_approval_goes_to_the_phone_and_the_answer_back_to_hermes(linked, monkeypatch):
    adapter, fake, events = linked
    resolved = []
    import tools.approval

    monkeypatch.setattr(
        tools.approval,
        "resolve_gateway_approval_card",
        lambda session_key, choice, request_id, **kw: resolved.append((session_key, choice, request_id)) or 1,
    )
    event = await turn(fake, events, "Clean the build folder", turn_id="t3")
    await adapter.on_processing_start(event)
    prompt = ExecApprovalPrompt(
        chat_id="owner", session_key="sk1", text="", actions=[("Allow", "once", "primary"), ("Deny", "deny", "danger")],
        command="rm -rf build", description="Deletes files", smart_denied=False, request_id="req1",
    )
    result = await adapter._send_exec_approval_prompt(prompt)
    assert result.success
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    card = next(m for m in fake.agent_frames() if m["type"] == "approval.required")
    assert card["approval_id"] == "req1" and card["title"] == "Run: rm -rf build"
    await fake.agent({"type": "approval.decision", "turn_id": "t3", "approval_id": "req1", "decision": "approve"})
    await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    assert resolved == [("sk1", "once", "req1")]


async def test_a_deny_only_card_is_never_shown_as_approvable(linked):
    adapter, fake, events = linked
    event = await turn(fake, events, "Run it", turn_id="t4")
    await adapter.on_processing_start(event)
    prompt = ExecApprovalPrompt(
        chat_id="owner", session_key="sk1", text="", actions=[("Deny", "deny", "danger")],
        command="x" * 900, description="", smart_denied=False, request_id="req2",
    )
    await adapter._send_exec_approval_prompt(prompt)
    await asyncio.sleep(0.2)
    assert not any(m["type"] == "approval.required" for m in fake.agent_frames())


async def test_a_reply_that_finishes_after_hang_up_goes_to_the_chat_as_the_calls_result(linked, monkeypatch):
    adapter, fake, events = linked
    posted = []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin, turn_id))
        return Posted(MESSAGE_ID, "ring")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    event = await turn(fake, events, "Run the tests and tell me", turn_id="t5")
    await adapter.on_processing_start(event)
    await adapter.send_draft("owner", 1, "Running them now.")
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await asyncio.sleep(0.1)
    await adapter.send("owner", "Running them now. All 40 passed.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert posted == [(" All 40 passed.".strip(), "call_turn", "t5")]


async def hang_up_then_answer(linked, monkeypatch, text, *, before=None, after=None, end="hangup"):
    """One call turn cut off by `end`, answered with `text`; returns the origins Twring was posted."""
    adapter, fake, events = linked
    posted = []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin))
        return Posted(MESSAGE_ID, "push")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    event = await turn(fake, events, "Maybe", turn_id="t60")
    await adapter.on_processing_start(event)
    if before is not None:
        await before()
    if end == "hangup":
        await fake.agent({"type": "turn.cancel", "turn_id": "t60", "reason": "call_ended"})
        await fake.send({"type": "channel.close", "channel": "ch_1"})
        await asyncio.sleep(0.1)
    else:
        adapter._drop_open_turns()
    if after is not None:
        await after()
    await adapter.send("owner", text)
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert [said for said, _ in posted] == [text]
    return posted[0][1]


async def test_a_request_for_the_owners_ok_kept_after_a_hang_up_keeps_its_command(linked, monkeypatch):
    adapter, fake, events = linked
    posted = []

    async def fake_post(http, server, token, text, *, exact=False, **_):
        posted.append(text if exact else twring.no_em_dashes(text))
        return Posted(MESSAGE_ID, "push")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    event = await turn(fake, events, "Tidy up", turn_id="t61")
    await adapter.on_processing_start(event)
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await asyncio.sleep(0.1)
    await adapter.send("owner", "On it \u2014 one step left.")
    await adapter.send("owner", "OK to run: rm a \u2014 b?", metadata={"is_approval_prompt": True})
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert "\n".join(posted).split("\n\n") == ["On it, one step left.", "OK to run: rm a \u2014 b?"]


async def test_a_short_goodbye_after_the_hang_up_is_a_message_not_a_ring(linked, hooks, monkeypatch):
    assert await hang_up_then_answer(linked, monkeypatch, "Fair enough, no rush.") == "text_turn"


@pytest.mark.parametrize("when", ["before", "after"])
async def test_a_short_answer_a_tool_worked_for_still_rings(linked, hooks, monkeypatch, when):
    async def tool():
        await call_hook(hooks, "pre_tool_call", tool_name="terminal", args={}, tool_call_id="c1")

    assert await hang_up_then_answer(linked, monkeypatch, "Tests passed.", **{when: tool}) == "call_turn"


async def test_a_short_answer_after_a_long_silent_wait_still_rings(linked, hooks, monkeypatch):
    monkeypatch.setattr(twring, "SILENT_WAIT_S", 0.05)

    async def wait():
        await asyncio.sleep(0.1)

    assert await hang_up_then_answer(linked, monkeypatch, "It is at nine.", before=wait) == "call_turn"


async def test_the_short_end_of_an_answer_the_caller_had_heard_does_not_ring(linked, hooks, call_results, monkeypatch):
    monkeypatch.setattr(twring, "SILENT_WAIT_S", 0.05)
    adapter, fake, events = linked
    event = await turn(fake, events, "Tell me the story", turn_id="t62")
    await adapter.on_processing_start(event)
    await adapter.send_draft("owner", 1, "Once upon a time.")
    await asyncio.sleep(0.1)
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await until(lambda: "ch_1" not in adapter._channels)
    await adapter.send("owner", "Once upon a time. The end.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert call_results == [("The end.", "text_turn", "t62")]


@pytest.mark.parametrize("end", ["hangup", "drop"])
async def test_work_that_fails_after_the_call_keeps_its_words_and_hermes_says_it_failed(
    linked, hooks, call_results, monkeypatch, end
):
    """Hermes ends the run as failed first, then sends its own notice with no turn or job named."""
    notices = []

    async def fake_deliver(http, server, token, content, *, ring, exact):
        notices.append((content, ring))
        return {"success": True, "message_id": "m"}

    monkeypatch.setattr(twring, "deliver", fake_deliver)
    adapter, fake, events = linked
    event = await turn(fake, events, "Move the files", turn_id="t63")
    await adapter.on_processing_start(event)
    await call_hook(hooks, "pre_tool_call", tool_name="terminal", args={}, tool_call_id="c1")
    if end == "hangup":
        await fake.send({"type": "channel.close", "channel": "ch_1"})
        await until(lambda: "ch_1" not in adapter._channels)
    else:
        adapter._drop_open_turns()
    await adapter.send_draft("owner", 1, "Two of three are moved.")
    await adapter.on_processing_complete(event, ProcessingOutcome.FAILURE)
    await adapter.send("owner", "Something failed.", metadata={})
    assert call_results == [("Two of three are moved.", "text_turn", "t63")]
    assert notices == [("Something failed.", False)]
    assert not adapter._orphan_text and not adapter._unsure and not adapter._turns


async def run_ends(hooks, event, **kwargs):
    """Hermes's on_session_end for the run of `event`, from that run's own thread."""
    from gateway.session_context import _SESSION_TURN_EVENT

    token = _SESSION_TURN_EVENT.set(event)
    try:
        await call_hook(hooks, "on_session_end", platform="twring", interrupted=False, **kwargs)
    finally:
        _SESSION_TURN_EVENT.reset(token)


@pytest.mark.parametrize("failed, origin", [(True, "text_turn"), (False, "call_turn"), (None, "call_turn")])
async def test_an_error_hermes_sends_as_its_reply_never_rings(linked, hooks, call_results, failed, origin):
    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await call_hook(hooks, "pre_tool_call", tool_name="terminal", args={}, tool_call_id="c1")
    await run_ends(hooks, event, completed=not failed, **({} if failed is None else {"failed": failed}))
    await adapter.send("owner", "The model provider kept failing.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert call_results == [("The model provider kept failing.", origin, "c1")]
    assert not adapter._failed


async def test_a_failed_run_of_another_chat_marks_nothing(linked, hooks, call_results):
    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await call_hook(hooks, "pre_tool_call", tool_name="terminal", args={}, tool_call_id="c1")
    other = SimpleNamespace(
        message_id=event.message_id, source=SimpleNamespace(platform=SimpleNamespace(value="telegram"))
    )
    await run_ends(hooks, other, completed=False, failed=True)
    await adapter.send("owner", "11 GB are free.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert call_results == [("11 GB are free.", "call_turn", "c1")]


async def test_hermes_status_notes_are_never_part_of_an_answer(linked, call_results):
    """1 January 2027: a ring opened with "Waiting for network, can't reach api.deepseek.com:443."""
    from gateway.run import _send_or_update_status_coro

    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    for note in ("Waiting for network.", "Network back after 193s."):
        result = await _send_or_update_status_coro(adapter, "owner", "s:run:1:lifecycle", note, None)
        assert result.success
    await adapter.send("owner", "It is 9:15.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert call_results == [("It is 9:15.", "call_turn", "c1")]


async def test_a_hermes_warning_is_a_quiet_chat_message(linked, monkeypatch):
    sent = []

    async def fake_deliver(http, server, token, content, *, ring, exact):
        sent.append((content, ring))
        return {"success": True, "message_id": "m"}

    monkeypatch.setattr(twring, "deliver", fake_deliver)
    adapter, fake, events = linked
    event = await turn(fake, events, "Go on", turn_id="t70")
    await adapter.on_processing_start(event)
    for key in ("s:run:1:warn", "warn", "s:run:1:lifecycle"):
        assert (await adapter.send_or_update_status("owner", key, f"note {key}")).success
    assert sent == [("note s:run:1:warn", False), ("note warn", False)]
    await adapter.send("owner", "Done.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert not any("note" in str(frame) for frame in fake.agent_frames())


async def test_work_the_owner_stopped_says_nothing_after_the_call(linked, call_results):
    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await adapter.send_draft("owner", 1, "Half of it.")
    await adapter.on_processing_complete(event, ProcessingOutcome.CANCELLED)
    assert call_results == []


async def test_a_goodbye_that_ends_in_a_polite_question_is_a_message(linked, hooks, monkeypatch):
    said = "Sounds good, no rush. Anything else you need?"
    assert await hang_up_then_answer(linked, monkeypatch, said) == "text_turn"


@pytest.mark.parametrize("words_first", [True, False])
async def test_short_words_with_a_file_after_the_hang_up_still_ring(linked, hooks, sending, lossy, words_first):
    adapter, fake, events = linked
    lossy.lost = lambda body: False
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    if words_first:
        await adapter.send_draft("owner", 1, "Here it is.")
    assert (await adapter.send_document("owner", sending.make("report.csv"))).success
    await adapter.send("owner", "Here it is.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert ("Here it is.", "call_turn") in lossy.seen()
    assert ("Here it is.", "text_turn") not in lossy.seen()


async def test_an_owed_answer_after_the_hang_up_still_rings(linked, hooks, monkeypatch):
    adapter, fake, events = linked

    async def returned_at_once():
        await adapter.on_processing_complete(events[-1], ProcessingOutcome.SUCCESS)

    assert await hang_up_then_answer(linked, monkeypatch, "Yes, at 9.", before=returned_at_once) == "call_turn"


async def test_a_long_answer_after_the_hang_up_still_rings(linked, hooks, monkeypatch):
    assert await hang_up_then_answer(linked, monkeypatch, "x" * twring.PARTING_CHARS) == "call_turn"


async def test_a_late_answer_after_the_hang_up_still_rings(linked, hooks, monkeypatch):
    monkeypatch.setattr(twring, "PARTING_S", 0.05)
    assert await hang_up_then_answer(linked, monkeypatch, "Fair enough.") == "call_turn"


async def test_an_answer_after_a_dropped_link_still_rings(linked, hooks, monkeypatch):
    assert await hang_up_then_answer(linked, monkeypatch, "Fair enough.", end="drop") == "call_turn"


async def test_a_hermes_that_reports_no_tools_still_rings(linked, monkeypatch):
    monkeypatch.setattr(twring, "_TOOL_HOOKS", False)
    assert await hang_up_then_answer(linked, monkeypatch, "Fair enough.") == "call_turn"


async def test_a_turn_folded_into_running_work_still_rings(linked, hooks, monkeypatch):
    adapter, fake, events = linked
    first = await turn(fake, events, "Deploy it", turn_id="t61")
    await adapter.on_processing_start(first)
    assert await hang_up_then_answer(linked, monkeypatch, "Deployed.") == "call_turn"


async def test_an_answer_after_hang_up_survives_one_lost_connection(linked, monkeypatch):
    adapter, fake, events = linked
    keys = []

    async def flaky_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        keys.append(idempotency_key)
        if len(keys) == 1:
            raise twring.LinkError("Could not reach the Twring server.")
        return Posted(MESSAGE_ID, "ring")

    monkeypatch.setattr(twring, "post_chat_message", flaky_post)
    event = await turn(fake, events, "Run the tests and tell me", turn_id="t5")
    await adapter.on_processing_start(event)
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await asyncio.sleep(0.1)
    await adapter.send("owner", "All 40 passed.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    # Twice with one key: the server shows it once even if the first did arrive.
    assert len(keys) == 2 and keys[0] and keys[0] == keys[1]


async def test_a_revoked_link_stops_without_retrying(monkeypatch):
    fake = FakeTwring()
    fake.close_with = 4403
    async with serve(fake.handler, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        monkeypatch.setenv("TWRING_TOKEN", TOKEN)
        monkeypatch.setenv("TWRING_SERVER", f"http://127.0.0.1:{port}")
        adapter = twring.TwringAdapter(PlatformConfig(enabled=True, extra={}))
        monkeypatch.setattr(adapter, "_acquire_platform_lock", lambda *a, **k: True)
        monkeypatch.setattr(adapter, "_release_platform_lock", lambda *a, **k: None)
        assert not await adapter.connect()
        await asyncio.sleep(1.5)
        assert len(fake.auth) == 1


async def test_only_a_scheduled_job_rings_other_notices_are_quiet_chat_messages(linked, monkeypatch):
    adapter, _, _ = linked
    calls = []

    async def fake_deliver(http, server, token, content, *, ring, exact):
        calls.append((content, ring))
        return {"success": True, "message_id": "m"}

    monkeypatch.setattr(twring, "deliver", fake_deliver)
    await adapter.send("owner", "Gateway shutting down.")
    await adapter.send("owner", "Backup finished: 3 files.", metadata={"job_id": "job_1", "notify": True})
    await adapter.send("owner", "Nightly report.", metadata={"job_id": "job_2", "notify": False})
    assert calls == [
        ("Gateway shutting down.", False),
        ("Backup finished: 3 files.", True),
        ("Nightly report.", False),
    ]


async def test_hermes_note_about_its_own_memory_stays_off_the_phone_unless_the_owner_asked(linked, monkeypatch):
    adapter, fake, _ = linked
    calls = []

    async def fake_deliver(http, server, token, content, *, ring, exact):
        calls.append(content)
        return {"success": True, "message_id": "m"}

    monkeypatch.setattr(twring, "deliver", fake_deliver)
    note = "\U0001f4be Self-improvement review: Memory updated"
    result = await adapter.send("owner", note)
    assert result.success and calls == []
    # An answer that only looks a little like it is still an answer.
    await adapter.send("owner", "\U0001f4be Memory updated: your flight is on Friday.")
    assert calls == ["\U0001f4be Memory updated: your flight is on Friday."]
    # Typed by the owner, the note is the answer; the next one is not.
    adapter._review_asked = True
    await adapter.send("owner", note)
    await adapter.send("owner", note)
    assert calls[1:] == [note]


async def test_a_quiet_message_has_no_em_dash_and_a_request_for_the_owners_ok_keeps_its_own(linked, monkeypatch):
    adapter, _, _ = linked
    posted = []

    async def fake_post(http, server, token, text, *, origin, exact=False):
        posted.append((text, exact))
        return twring.Posted(message_id="m", delivery="push")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    await adapter.send("owner", "Restarted \u2014 all good.")
    await adapter.send("owner", "OK to run: rm a \u2014 b?", metadata={"is_approval_prompt": True})
    assert posted == [("Restarted, all good.", False), ("OK to run: rm a \u2014 b?", True)]


async def test_turn_numbers_restart_each_call_so_a_second_call_still_reaches_hermes(linked):
    """Twring numbers turns per call (turn_1, turn_2...); Hermes refuses a repeated message id."""
    _, fake, events = linked
    first = await turn(fake, events, "First call", turn_id="turn_1")
    await fake.send({"type": "channel.open", "channel": "ch_2", "agent": "hermes"})
    await fake.send({"type": "channel.message", "channel": "ch_2", "message": {
        "type": "session.hello", "protocol": "cord-agent/1", "session_id": "s2", "call_id": "c2", "capabilities_requested": []}})
    await fake.send({"type": "channel.message", "channel": "ch_2", "message": {
        "type": "user.turn", "session_id": "s2", "turn_id": "turn_1", "text": "Second call",
        "started_at": "x", "committed_at": "x"}})
    for _ in range(100):
        if len(events) == 2:
            break
        await asyncio.sleep(0.02)
    assert [e.text for e in events] == ["First call", "Second call"]
    assert events[0].message_id != events[1].message_id == events[1].message_id
    assert first.message_id != events[1].message_id


async def test_a_typed_slash_command_reaches_hermes_untagged(linked):
    _, fake, events = linked
    event = await turn(fake, events, "/approve", surface="text", turn_id="t8")
    assert event.text == "/approve"


async def test_hanging_up_mid_answer_keeps_hermes_working_and_saves_the_rest(linked, monkeypatch):
    """Twring cancels the running turn as the call ends (`call_ended`); that is a hang-up, not the
    owner saying stop, so Hermes is not stopped and the rest of its answer goes to the chat."""
    adapter, fake, events = linked
    posted, stops = [], []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin, turn_id))
        return Posted(MESSAGE_ID, "push")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    event = await turn(fake, events, "Back up the database and tell me", turn_id="t9")
    await adapter.on_processing_start(event)
    await adapter.send_draft("owner", 1, "Starting the backup.")
    await fake.agent({"type": "turn.cancel", "turn_id": "t9", "reason": "call_ended"})
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await asyncio.sleep(0.1)
    stops = [e for e in events if e.text == "/stop"]
    await adapter.send("owner", "Starting the backup. Done: 2 GB saved.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert stops == []
    assert posted == [("Done: 2 GB saved.", "call_turn", "t9")]


async def test_a_replaced_turn_stops_hermes_and_its_stop_note_is_not_spoken(linked):
    """Twring cancels a running turn when the owner's next turn replaces it; Hermes's run stops
    too, as with Twring's own connector, and Hermes's "stopped" note is not read out."""
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up the logs", turn_id="t10")
    await adapter.on_processing_start(event)
    await adapter.send_draft("owner", 1, "Cleaning up")
    await fake.agent({"type": "turn.cancel", "turn_id": "t10", "reason": "barge_in"})
    for _ in range(100):
        if any(e.text == "/stop" for e in events):
            break
        await asyncio.sleep(0.02)
    stop = next(e for e in events if e.text == "/stop")
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t10")
    assert next(m for m in fake.agent_frames() if m["type"] == "done")["status"] == "cancelled"
    nxt = await turn(fake, events, "Actually, leave them", turn_id="t11")
    await adapter.send("owner", "⚡ Stopped.", reply_to=stop.message_id)
    await adapter.on_processing_start(nxt)
    await adapter.send("owner", "Okay, I left them alone.", reply_to=nxt.message_id)
    await adapter.on_processing_complete(nxt, ProcessingOutcome.SUCCESS)
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t11")
    spoken = "".join(m.get("delta", "") for m in fake.agent_frames() if m.get("turn_id") == "t11")
    assert spoken == "Okay, I left them alone."


async def test_a_cancelled_turn_hermes_has_not_started_does_not_stop_the_running_one(linked):
    adapter, fake, events = linked
    running = await turn(fake, events, "Run the report", turn_id="t12")
    await adapter.on_processing_start(running)
    await turn(fake, events, "and email it", turn_id="t13")
    await fake.agent({"type": "turn.cancel", "turn_id": "t13", "reason": "superseded"})
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t13")
    assert not any(e.text == "/stop" for e in events)


async def test_hermes_busy_notes_about_a_waiting_turn_are_not_spoken(linked):
    """Speaking while Hermes works makes Hermes note it ("Redirected current run..."), anchored to
    the new turn; on a phone call that note is noise, so it is dropped."""
    adapter, fake, events = linked
    running = await turn(fake, events, "What's using the disk?", turn_id="t14")
    await adapter.on_processing_start(running)
    later = await turn(fake, events, "only the big ones", turn_id="t15")
    result = await adapter.send("owner", "↪ Redirected current run. I'll adjust.", reply_to=later.message_id)
    assert result.success
    await asyncio.sleep(0.1)
    assert not any("Redirected" in m.get("delta", "") for m in fake.agent_frames())


async def test_a_message_hermes_folded_into_the_running_turn_is_closed_when_it_ends(linked):
    """A message typed while Hermes works is folded into that run (Hermes's default); Hermes never
    starts it on its own, so it is closed when the run it joined ends, not left waiting."""
    adapter, fake, events = linked
    running = await turn(fake, events, "What's using the disk?", surface="text", turn_id="t16")
    await adapter.on_processing_start(running)
    await turn(fake, events, "only the big ones", surface="text", turn_id="t17")
    await adapter.send("owner", "The logs folder, at 4 GB.", reply_to=running.message_id)
    await adapter.on_processing_complete(running, ProcessingOutcome.SUCCESS)
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t17")
    first = [m for m in fake.agent_frames() if m.get("turn_id") == "t16"]
    assert "".join(m.get("delta", "") for m in first) == "The logs folder, at 4 GB."
    folded = [m for m in fake.agent_frames() if m.get("turn_id") == "t17"]
    assert [m["type"] for m in folded] == ["done"] and folded[0]["status"] == "completed"


async def test_text_left_over_from_a_stopped_turn_is_not_spoken_in_the_next(linked):
    adapter, fake, events = linked
    stopped = await turn(fake, events, "Count the files", turn_id="t18")
    await adapter.on_processing_start(stopped)
    await fake.agent({"type": "turn.cancel", "turn_id": "t18", "reason": "barge_in"})
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t18")
    await turn(fake, events, "Never mind", turn_id="t19")
    await adapter.send("owner", "There are 120 files.", reply_to=stopped.message_id)
    await adapter.on_processing_complete(stopped, ProcessingOutcome.CANCELLED)
    await asyncio.sleep(0.1)
    assert not any("120" in m.get("delta", "") for m in fake.agent_frames())


def test_call_instructions_keep_answers_short_and_keep_hermes_off_the_token():
    hint = twring.CALL_HINT
    assert "one to three short sentences" in hint
    assert "TWRING_TOKEN" in hint and "cron" in hint
    assert "twring_message_owner" in hint and "twring_ring_owner" in hint
    assert "twring:twring" in hint
    assert "still working back once" in hint and "never start one twice" in hint
    assert "\u2014" not in hint


async def test_a_turn_cancelled_before_hermes_reached_it_is_stopped_when_it_starts(linked):
    """Twring merges a superseded, unheard turn into the next one; if Hermes reaches the old one
    later anyway, it is stopped at once and nothing from it is spoken."""
    adapter, fake, events = linked
    old = await turn(fake, events, "Check the", turn_id="t20")
    await fake.agent({"type": "turn.cancel", "turn_id": "t20", "reason": "superseded"})
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t20")
    await turn(fake, events, "Check the backups", turn_id="t21")
    await adapter.on_processing_start(old)
    for _ in range(100):
        if any(e.text == "/stop" for e in events):
            break
        await asyncio.sleep(0.02)
    assert any(e.text == "/stop" for e in events)
    await adapter.send_draft("owner", 1, "Checking the")
    await asyncio.sleep(0.1)
    assert not any(m.get("turn_id") == "t21" for m in fake.agent_frames())


async def test_an_unanchored_leftover_from_a_stopped_run_is_not_posted_to_the_chat(linked, monkeypatch):
    adapter, fake, events = linked
    posted = []

    async def fake_deliver(http, server, token, content, *, ring, exact):
        posted.append(content)
        return {"success": True, "message_id": "m"}

    monkeypatch.setattr(twring, "deliver", fake_deliver)
    stopped = await turn(fake, events, "Count the files", turn_id="t22")
    await adapter.on_processing_start(stopped)
    await fake.agent({"type": "turn.cancel", "turn_id": "t22", "reason": "barge_in"})
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t22")
    await adapter.send("owner", "There are 120 files.")
    await adapter.send("owner", "Backup done.", metadata={"job_id": "job_9"})
    assert posted == ["Backup done."]


async def test_a_turn_hermes_queued_behind_other_work_still_gets_its_answer_spoken(linked):
    """Busy with other work (a background delegation's result), Hermes takes a spoken turn and
    returns at once, answering it a few seconds later; the answer is spoken on the call, not
    posted to the chat (seen live on 2026-11-11)."""
    adapter, fake, events = linked
    event = await turn(fake, events, "Are you there?", turn_id="t23")
    await adapter.on_processing_start(event)
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    await asyncio.sleep(0.1)
    assert not any(m["type"] == "done" and m["turn_id"] == "t23" for m in fake.agent_frames())
    await adapter.send("owner", "Yes, I'm here.")
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t23")
    frames = [m for m in fake.agent_frames() if m.get("turn_id") == "t23"]
    assert "".join(m.get("delta", "") for m in frames) == "Yes, I'm here."
    assert frames[-1]["status"] == "completed"


async def test_a_late_answer_to_a_replaced_waiting_turn_is_not_spoken_in_the_next(linked):
    adapter, fake, events = linked
    first = await turn(fake, events, "Are you there?", turn_id="t24")
    await adapter.on_processing_start(first)
    await adapter.on_processing_complete(first, ProcessingOutcome.SUCCESS)
    await fake.agent({"type": "turn.cancel", "turn_id": "t24", "reason": "superseded"})
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t24")
    second = await turn(fake, events, "What time is it?", turn_id="t25")
    await adapter.on_processing_start(second)
    await adapter.send("owner", "Yes, I'm here.", reply_to=first.message_id)
    await adapter.send("owner", "It's noon.", reply_to=second.message_id)
    await adapter.on_processing_complete(second, ProcessingOutcome.SUCCESS)
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t25")
    spoken = "".join(m.get("delta", "") for m in fake.agent_frames() if m.get("turn_id") == "t25")
    assert spoken == "It's noon."


async def test_a_scheduled_job_result_rings_even_while_a_turn_is_open(linked, monkeypatch):
    """A cron job's result is its own message that rings the phone; it is never folded into the
    reply of whatever call or chat turn happens to be open (seen live on 2026-11-11)."""
    adapter, fake, events = linked
    calls = []

    async def fake_deliver(http, server, token, content, *, ring, exact):
        calls.append((content, ring))
        return {"success": True, "message_id": "m"}

    monkeypatch.setattr(twring, "deliver", fake_deliver)
    event = await turn(fake, events, "Hello?", surface="text", turn_id="t26")
    await adapter.on_processing_start(event)
    await adapter.send("owner", "There are 11 GB free.", metadata={"job_id": "job_3"})
    await asyncio.sleep(0.1)
    assert calls == [("There are 11 GB free.", True)]
    assert not any("11 GB" in m.get("delta", "") for m in fake.agent_frames())


async def test_a_delayed_answer_after_hang_up_reaches_the_chat(linked, monkeypatch):
    adapter, fake, events = linked
    posted = []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin, turn_id))
        return Posted(MESSAGE_ID, "push")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    event = await turn(fake, events, "How much disk is free?", turn_id="t27")
    await adapter.on_processing_start(event)
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    await fake.agent({"type": "turn.cancel", "turn_id": "t27", "reason": "call_ended"})
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await asyncio.sleep(0.1)
    result = await adapter.send("owner", "11 GB are free.")
    assert posted == [("11 GB are free.", "call_turn", "t27")]
    assert result.success and result.message_id == MESSAGE_ID


async def test_hanging_up_before_hermes_returns_still_saves_the_late_answer_as_the_calls_result(linked, monkeypatch):
    adapter, fake, events = linked
    posted = []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin, turn_id))
        return Posted(MESSAGE_ID, "push")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    event = await turn(fake, events, "How much disk is free?", turn_id="t28")
    await adapter.on_processing_start(event)
    await fake.agent({"type": "turn.cancel", "turn_id": "t28", "reason": "call_ended"})
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await asyncio.sleep(0.1)
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    await adapter.send("owner", "11 GB are free.")
    assert posted == [("11 GB are free.", "call_turn", "t28")]


async def test_a_late_answer_goes_to_the_turn_that_waits_for_it_not_a_newer_one(linked):
    adapter, fake, events = linked
    owed = await turn(fake, events, "Are you there?", turn_id="t29")
    await adapter.on_processing_start(owed)
    await turn(fake, events, "Hello?", turn_id="t30")
    await adapter.on_processing_complete(owed, ProcessingOutcome.SUCCESS)
    await adapter.send("owner", "Yes, I'm here.")
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t29")
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t30")
    first = "".join(m.get("delta", "") for m in fake.agent_frames() if m.get("turn_id") == "t29")
    assert first == "Yes, I'm here."
    assert not any(m.get("delta") for m in fake.agent_frames() if m.get("turn_id") == "t30")


async def test_a_turn_waiting_for_its_late_answer_keeps_telling_twring_hermes_is_working(linked, monkeypatch):
    """Twring ends a quiet turn after 30 s, so a turn waiting for Hermes's late answer sends
    activity while it waits."""
    adapter, fake, events = linked
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.05)
    event = await turn(fake, events, "Are you there?", turn_id="t31")
    await adapter.on_processing_start(event)
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    await asyncio.sleep(0.3)
    beats = [m for m in fake.agent_frames() if m["type"] == "activity" and m["turn_id"] == "t31"]
    assert len(beats) >= 2
    await adapter.send("owner", "Yes, I'm here.")
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t31")
    count = len([m for m in fake.agent_frames() if m["type"] == "activity" and m["turn_id"] == "t31"])
    await asyncio.sleep(0.2)
    assert len([m for m in fake.agent_frames() if m["type"] == "activity" and m["turn_id"] == "t31"]) == count


async def test_hermes_typing_tells_twring_it_is_working_once_a_turn_runs_long(linked, monkeypatch):
    """The typing heartbeat keeps a long turn alive on Twring (it ends a quiet turn after 30 s), but
    not in the turn's first ACTIVITY_EVERY_S: an early activity would stop Twring from merging a
    turn the owner only paused in with its second half."""
    adapter, fake, events = linked
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.3)
    event = await turn(fake, events, "Run the backups", turn_id="t32")
    await adapter.on_processing_start(event)

    def beats():
        return [m for m in fake.agent_frames() if m["type"] == "activity" and m["turn_id"] == "t32"]

    await adapter.send_typing("owner")
    await asyncio.sleep(0.1)
    await adapter.send_typing("owner")
    await asyncio.sleep(0.05)
    assert beats() == []
    await asyncio.sleep(0.2)
    await adapter.send_typing("owner")
    await fake.wait_for(lambda m: m["type"] == "activity" and m["turn_id"] == "t32")
    await adapter.send_typing("owner")
    await asyncio.sleep(0.05)
    assert len(beats()) == 1
    await asyncio.sleep(0.3)
    await adapter.send_typing("owner")
    await asyncio.sleep(0.05)
    assert len(beats()) == 2


class FakeContext:
    def __init__(self, hooks=True, fail=False):
        self.hooks: dict = {}
        self._fail = fail
        if hooks:
            self.register_hook = self._register_hook

    def _register_hook(self, name, callback, **kwargs):
        if self._fail:
            raise RuntimeError("no hooks here")
        self.hooks[name] = callback

    def register_platform(self, **kwargs):
        pass

    def register_cli_command(self, **kwargs):
        pass


@pytest.fixture
def hooks(monkeypatch):
    """Registers the plugin as Hermes does; the hooks are then called as Hermes's worker thread would."""
    monkeypatch.setattr(twring, "_TOOL_HOOKS", False)
    ctx = FakeContext()
    twring.register(ctx)
    return ctx.hooks


async def call_hook(hooks, name, **kwargs):
    """Calls a hook from another thread, as Hermes does, and checks it returns None."""
    result = await asyncio.to_thread(hooks[name], **kwargs)
    assert result is None
    await asyncio.sleep(0.05)


async def test_hermes_tools_reach_twring_as_tool_events_of_the_running_turn(linked, hooks):
    adapter, fake, events = linked
    event = await turn(fake, events, "Check the disk", turn_id="t40")
    await adapter.on_processing_start(event)
    await call_hook(hooks, "pre_tool_call", tool_name="terminal", args={"command": "df"}, tool_call_id="call_1", task_id="x")
    await call_hook(hooks, "post_tool_call", tool_name="terminal", args={}, result="ok", tool_call_id="call_1", status="ok")
    await call_hook(hooks, "post_tool_call", tool_name="terminal", args={}, result="ok", tool_call_id="call_1", status="ok")
    await fake.wait_for(lambda m: m["type"] == "tool.end")
    frames = [m for m in fake.agent_frames() if m.get("turn_id") == "t40" and m["type"].startswith("tool.")]
    assert [m["type"] for m in frames] == ["tool.start", "tool.end"]
    assert frames[0]["tool_call_id"] == "call_1" and frames[0]["tool_name"] == "terminal"
    assert frames[0]["display_label"]
    assert frames[1] == {**frames[1], "tool_call_id": "call_1", "status": "success"}


@pytest.mark.parametrize(("hermes", "twring_status"), [("error", "error"), ("blocked", "error"), ("cancelled", "cancelled")])
async def test_a_failed_or_blocked_tool_ends_as_an_error(linked, hooks, hermes, twring_status):
    adapter, fake, events = linked
    event = await turn(fake, events, "Delete it", turn_id="t41")
    await adapter.on_processing_start(event)
    long_name = "n" * 300
    await call_hook(hooks, "pre_tool_call", tool_name=long_name, args={}, tool_call_id="")
    await call_hook(hooks, "post_tool_call", tool_name=long_name, args={}, result="", tool_call_id="", status=hermes)
    await fake.wait_for(lambda m: m["type"] == "tool.end")
    start = next(m for m in fake.agent_frames() if m["type"] == "tool.start")
    end = next(m for m in fake.agent_frames() if m["type"] == "tool.end")
    assert len(start["tool_name"]) == 128
    assert 1 <= len(start["tool_call_id"]) <= 128 and end["tool_call_id"] == start["tool_call_id"]
    assert end["status"] == twring_status


async def test_a_tool_with_no_twring_turn_running_is_not_reported(linked, hooks):
    adapter, fake, events = linked
    await call_hook(hooks, "pre_tool_call", tool_name="terminal", args={}, tool_call_id="call_2")
    await call_hook(hooks, "post_tool_call", tool_name="terminal", args={}, result="", tool_call_id="call_2", status="ok")
    event = await turn(fake, events, "Hello", turn_id="t42")  # waiting, not started by Hermes
    await call_hook(hooks, "pre_tool_call", tool_name="terminal", args={}, tool_call_id="call_3")
    await adapter.on_processing_start(event)
    await call_hook(hooks, "post_tool_call", tool_name="terminal", args={}, result="", tool_call_id="call_3", status="ok")
    assert not any(m["type"].startswith("tool.") for m in fake.agent_frames())


async def test_tool_hooks_return_none_and_never_raise_when_the_adapter_is_closed_or_gone(hooks):
    loop = asyncio.new_event_loop()
    loop.close()

    class Gone:
        _loop = loop

    gone = Gone()
    twring._ADAPTERS.add(gone)
    try:
        assert hooks["pre_tool_call"](tool_name="terminal", tool_call_id="c") is None
        assert hooks["post_tool_call"](tool_name="terminal", tool_call_id="c", status="ok") is None
        assert hooks["pre_tool_call"]() is None
    finally:
        twring._ADAPTERS.discard(gone)
    del gone
    assert hooks["post_tool_call"](tool_name=None, tool_call_id=7, status=object()) is None


async def test_session_ready_declares_tools_when_hermes_tool_hooks_are_registered(hooks, linked):
    _, fake, _ = linked
    ready = next(m for m in fake.agent_frames() if m["type"] == "session.ready")
    assert ready["capabilities"]["tools"] is True


@pytest.mark.parametrize("ctx", [FakeContext(hooks=False), FakeContext(fail=True)])
def test_without_tool_hooks_twring_is_not_told_hermes_reports_tools(monkeypatch, ctx):
    monkeypatch.setattr(twring, "_TOOL_HOOKS", True)
    twring.register(ctx)
    assert twring._TOOL_HOOKS is False


async def test_a_message_folded_into_a_failed_run_is_closed_as_failed(linked):
    adapter, fake, events = linked
    running = await turn(fake, events, "Check the server", surface="text", turn_id="t33")
    await adapter.on_processing_start(running)
    await turn(fake, events, "and the disk", surface="text", turn_id="t34")
    await adapter.on_processing_complete(running, ProcessingOutcome.FAILURE)
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t34")
    folded = next(m for m in fake.agent_frames() if m["type"] == "done" and m["turn_id"] == "t34")
    assert folded["status"] == "failed"


TWRING_SESSION = "agent:main:twring:dm:owner"


async def test_a_phone_approval_during_a_call_is_asked_on_the_call_and_answered_there(linked, monkeypatch):
    adapter, fake, events = linked
    import tools.approval

    def must_not_run(*args, **kwargs):
        raise AssertionError("a transport approval is answered by the transport, not the gateway")

    monkeypatch.setattr(tools.approval, "resolve_gateway_approval_card", must_not_run)
    event = await turn(fake, events, "Clean the build folder", turn_id="t20")
    await adapter.on_processing_start(event)
    asking = asyncio.create_task(
        asyncio.to_thread(twring_calls.ask_in_call, TWRING_SESSION, "req20", "rm -rf build", "Deletes files", 5)
    )
    await fake.wait_for(lambda m: m["type"] == "approval.required" and m["approval_id"] == "req20")
    await fake.agent({"type": "approval.decision", "turn_id": "t20", "approval_id": "req20", "decision": "approve"})
    assert await asking == "approve"
    await fake.wait_for(lambda m: m["type"] == "approval.resolved" and m["decision"] == "approve")


async def test_a_phone_approval_with_no_answer_on_the_call_is_denied(linked):
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", turn_id="t21")
    await adapter.on_processing_start(event)
    answer = await asyncio.to_thread(twring_calls.ask_in_call, TWRING_SESSION, "req21", "rm x", "", 0.3)
    assert answer == "deny"
    await fake.wait_for(lambda m: m["type"] == "approval.resolved" and m.get("by") == "timeout")


async def test_another_platform_is_not_asked_on_a_twring_turn(linked):
    adapter, fake, events = linked
    for surface, turn_id in ((None, "t22"), ("text", "t23")):
        event = await turn(fake, events, "Clean up", surface=surface, turn_id=turn_id)
        await adapter.on_processing_start(event)
        assert await asyncio.to_thread(twring_calls.ask_in_call, "agent:main:telegram:dm:42", "req23", "rm x", "", 1) is None
    assert not any(m["type"] == "approval.required" for m in fake.agent_frames())


async def test_a_call_that_drops_while_asking_hands_the_approval_to_the_phone_card(linked):
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", turn_id="t24")
    await adapter.on_processing_start(event)
    asking = asyncio.create_task(asyncio.to_thread(twring_calls.ask_in_call, TWRING_SESSION, "req24", "rm x", "", 5))
    await fake.wait_for(lambda m: m["type"] == "approval.required" and m["approval_id"] == "req24")
    adapter._drop_open_turns()
    assert await asking is None


async def test_an_answer_after_the_call_wait_ran_out_does_not_show_as_approved(linked):
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", turn_id="t25")
    await adapter.on_processing_start(event)
    answer = await asyncio.to_thread(twring_calls.ask_in_call, TWRING_SESSION, "req25", "rm x", "", 0.2)
    assert answer == "deny"
    await fake.wait_for(lambda m: m["type"] == "approval.resolved" and m["approval_id"] == "req25")
    waiting: concurrent.futures.Future = concurrent.futures.Future()
    waiting.cancel()
    adapter._approvals["req25b"] = (TWRING_SESSION, next(iter(adapter._turns)), waiting)
    await adapter._on_approval_decision({"approval_id": "req25b", "decision": "approve"})
    await asyncio.sleep(0.05)
    assert not any(
        m["type"] == "approval.resolved" and m.get("decision") == "approve" for m in fake.agent_frames()
    )


async def test_an_answer_that_lands_as_the_wait_runs_out_stands(linked, monkeypatch):
    adapter, fake, events = linked

    class LandsAtTheBuzzer(concurrent.futures.Future):
        def result(self, timeout=None):
            if timeout is not None and not self.done():
                self.set_result("approve")
                raise concurrent.futures.TimeoutError()
            return super().result(timeout)

    async def open_card(*args):
        return LandsAtTheBuzzer()

    monkeypatch.setattr(adapter, "_open_call_approval", open_card)
    answer = await asyncio.to_thread(adapter._ask_in_call, TWRING_SESSION, "req26", "rm x", "", 1)
    assert answer == "approve"


async def test_a_card_that_opens_too_late_is_closed_not_left_waiting(linked, monkeypatch):
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", turn_id="t27")
    await adapter.on_processing_start(event)
    real_open = adapter._open_call_approval

    async def slow_open(*args):
        await asyncio.sleep(0.3)
        return await real_open(*args)

    monkeypatch.setattr(adapter, "_open_call_approval", slow_open)
    monkeypatch.setattr(adapter, "_open_card_timeout_s", 0.05)
    assert await asyncio.to_thread(adapter._ask_in_call, TWRING_SESSION, "req27", "rm x", "", 1) is None
    await asyncio.sleep(0.4)
    assert "req27" not in adapter._approvals
    assert not any(m["type"] == "approval.required" and m["approval_id"] == "req27" for m in fake.agent_frames())


# ── Approvals in a typed turn ─────────────────────────────────────────────────────────────────


class Gate:
    """Hermes's approval queue, as far as a card uses it: who waits, and who is told when it ends."""

    def __init__(self, monkeypatch):
        import tools.approval

        self.waiting: dict[str, list] = {}
        self.answers: list[tuple] = []
        monkeypatch.setattr(tools.approval, "observe_gateway_settle", self._observe, raising=False)
        monkeypatch.setattr(tools.approval, "resolve_gateway_approval_card", self._resolve)
        # What answers a request Hermes asked in its own words.
        monkeypatch.setattr(tools.approval, "resolve_gateway_approval", self._resolve)
        monkeypatch.setattr(
            tools.approval, "approve_gateway_text_requests",
            lambda session_key, choice, ids: [i for i in ids if self._resolve(session_key, choice, i)], raising=False,
        )
        pending = lambda session_key: [{"request_id": request_id} for request_id in self.waiting]  # noqa: E731
        monkeypatch.setattr(tools.approval, "list_gateway_approvals", pending)
        monkeypatch.setattr(
            "gateway.approval_actor.answerable_request_ids", lambda *a, request_id, **k: ([request_id], None)
        )

    def ask(self, request_id):
        self.waiting[request_id] = []

    def _observe(self, session_key, request_id, observer):
        if request_id not in self.waiting:
            return False
        self.waiting[request_id].append(observer)
        return True

    def _resolve(self, session_key, choice, request_id, **kwargs):
        if request_id not in self.waiting:
            return 0
        self.answers.append((session_key, choice, request_id))
        self.end(request_id, "resolved")
        return 1

    def end(self, request_id, reason):
        """Hermes stops waiting; it says so on the agent's thread."""
        for observer in self.waiting.pop(request_id):
            thread = concurrent.futures.ThreadPoolExecutor(1)
            thread.submit(observer, reason).result()
            thread.shutdown()


@pytest.fixture
def gate(monkeypatch):
    return Gate(monkeypatch)


def approval(request_id="req1", command="rm -rf build", description="Deletes files", choices=("once", "session", "deny")):
    return ExecApprovalPrompt(
        chat_id="owner", session_key=TWRING_SESSION, text="", actions=[(c, c, "") for c in choices],
        command=command, description=description, smart_denied=False, request_id=request_id,
    )


async def typed_run(linked, turn_id="t40", **more):
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", surface="text", turn_id=turn_id, **more)
    await adapter.on_processing_start(event)
    return event


def frames(fake, kind, turn_id=None):
    return [m for m in fake.agent_frames() if m["type"] == kind and turn_id in (None, m.get("turn_id"))]


def ask_transport(request_id, command="rm -rf build", timeout_s=5):
    """The phone-approval transport asking first on the open turn, from Hermes's worker thread."""
    return asyncio.create_task(
        asyncio.to_thread(twring_calls.ask_in_call, TWRING_SESSION, request_id, command, "Deletes files", timeout_s)
    )


async def decide(fake, request_id, decision, turn_id="t40"):
    await fake.agent({"type": "approval.decision", "turn_id": turn_id, "approval_id": request_id, "decision": decision})
    await fake.wait_for(lambda m: m["type"] == "approval.resolved" and m["approval_id"] == request_id)


@pytest.mark.parametrize("decision, choice", [("approve", "once"), ("deny", "deny")])
async def test_an_approval_in_a_typed_turn_is_a_card_on_that_turn(linked, gate, monkeypatch, decision, choice):
    adapter, fake, _ = linked
    monkeypatch.setattr(twring, "_approval_wait_s", lambda: 300)
    await typed_run(linked)
    gate.ask("req1")
    result = await adapter._send_exec_approval_prompt(approval())
    assert result.success
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    (card,) = frames(fake, "approval.required")
    assert (card["turn_id"], card["approval_id"], card["action"]) == ("t40", "req1", "run_command")
    assert card["title"] == "Run a command"
    assert card["description"] == "rm -rf build\n\nWhy: Deletes files"
    assert card["expires_in_s"] == 300
    assert gate.answers == []  # nothing is decided until the owner taps
    await decide(fake, "req1", decision)
    assert gate.answers == [(TWRING_SESSION, choice, "req1")]
    await asyncio.sleep(0.05)
    (closed,) = frames(fake, "approval.resolved")
    assert (closed["decision"], closed["by"]) == (decision, "owner")


@pytest.mark.parametrize(
    "prompt",
    [
        approval(command="x" * 201),
        approval(command="\U0001f5d1" * 101),
        approval(choices=("deny",)),
        approval(request_id=None),
    ],
    ids=["long", "long-emoji", "deny-only", "no-id"],
)
async def test_a_command_the_card_cannot_show_whole_goes_to_hermes_own_prompt(linked, gate, prompt):
    adapter, fake, _ = linked
    await typed_run(linked)
    gate.ask("req1")
    assert not (await adapter._send_exec_approval_prompt(prompt)).success
    await asyncio.sleep(0.05)
    assert frames(fake, "approval.required") == [] and frames(fake, "text.delta") == []
    assert adapter._approvals == {}


@pytest.mark.parametrize("length, messages", [(200, 0), (201, 1)])
async def test_hermes_sends_a_command_apart_only_when_the_card_cannot_hold_it(linked, gate, monkeypatch, length, messages):
    """Hermes's own template, up to the card: over the budget it sends the command as a message, and
    still offers "once", so the card has to check the length itself."""
    adapter, fake, _ = linked
    import tools.approval

    monkeypatch.setattr(tools.approval, "restrict_gateway_approval_card_to_deny", lambda *a, **k: None)
    await typed_run(linked)
    gate.ask("req1")
    result = await adapter.send_exec_approval("owner", "x" * length, TWRING_SESSION, description="", request_id="req1")
    await asyncio.sleep(0.05)
    assert result.success is (messages == 0)
    assert len(frames(fake, "text.delta")) == messages
    assert [c["description"] for c in frames(fake, "approval.required")] == (["x" * length] if messages == 0 else [])


@pytest.mark.parametrize("reason, by", [("timeout", "timeout"), ("interrupted", "cancelled"), ("resolved", "cancelled")])
async def test_a_request_hermes_settles_itself_closes_its_card_as_denied(linked, gate, monkeypatch, reason, by):
    monkeypatch.setattr(twring, "CHOICE_S", 0.1)
    adapter, fake, _ = linked
    await typed_run(linked)
    gate.ask("req1")
    await adapter._send_exec_approval_prompt(approval())
    gate.end("req1", reason)
    await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    # A tap that comes after it grants nothing and says nothing more.
    await fake.agent({"type": "approval.decision", "turn_id": "t40", "approval_id": "req1", "decision": "approve"})
    await asyncio.sleep(0.05)
    (closed,) = frames(fake, "approval.resolved")
    assert (closed["approval_id"], closed["decision"], closed["by"]) == ("req1", "deny", by)
    assert gate.answers == [] and adapter._approvals == {}


async def test_a_repeated_or_settled_request_makes_no_second_card(linked, gate):
    adapter, fake, _ = linked
    await typed_run(linked)
    gate.ask("req1")
    assert (await adapter._send_exec_approval_prompt(approval())).success
    assert (await adapter._send_exec_approval_prompt(approval())).success
    await decide(fake, "req1", "deny")
    assert (await adapter._send_exec_approval_prompt(approval())).success
    await asyncio.sleep(0.05)
    assert len(frames(fake, "approval.required")) == 1


async def test_one_card_waits_in_a_turn_and_the_next_can_follow(linked, gate):
    """Twring denies a second card at once while one waits, and Hermes would take that for the
    owner's no: it asks in its own words instead."""
    adapter, fake, _ = linked
    await typed_run(linked)
    for request_id in ("req1", "req2", "req3"):
        gate.ask(request_id)
    assert (await adapter._send_exec_approval_prompt(approval("req1", command="rm one"))).success
    assert not (await adapter._send_exec_approval_prompt(approval("req2", command="rm two"))).success
    await decide(fake, "req1", "deny")
    assert (await adapter._send_exec_approval_prompt(approval("req3", command="rm three"))).success
    await decide(fake, "req3", "approve")
    assert gate.answers == [(TWRING_SESSION, "deny", "req1"), (TWRING_SESSION, "once", "req3")]
    assert list(gate.waiting) == ["req2"]  # nobody answered it
    assert [c["approval_id"] for c in frames(fake, "approval.required")] == ["req1", "req3"]


@pytest.mark.parametrize("how", ["drop", "disconnect"])
async def test_a_dropped_link_ends_hermes_own_wait_for_a_typed_card(linked, gate, how):
    adapter, fake, events = linked
    await typed_run(linked)
    gate.ask("req1")
    await adapter._send_exec_approval_prompt(approval())
    if how == "drop":
        await fake.socket.close(code=1011)
    else:
        await adapter.disconnect()
    await until(lambda: gate.answers)
    assert gate.answers == [(TWRING_SESSION, "deny", "req1")] and adapter._approvals == {}


async def test_a_dropped_link_leaves_a_calls_own_approval_as_it_was(linked, gate):
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", turn_id="t43")
    await adapter.on_processing_start(event)
    gate.ask("req1")
    await adapter._send_exec_approval_prompt(approval())
    adapter._drop_open_turns()
    assert gate.answers == [] and "req1" in adapter._approvals


@pytest.mark.parametrize("surface", ["text", None])
async def test_a_tap_just_after_the_wait_ran_out_never_leaves_the_card_allowed(linked, surface):
    """The wait ends on Hermes's thread; the tap can reach the loop before the card is closed. A
    call's card went with the tap, so there the frames stay as they were: none."""
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", surface=surface, turn_id="t44")
    await adapter.on_processing_start(event)
    waiting = await adapter._open_call_approval(TWRING_SESSION, "req1", "rm x", "", 30)
    assert waiting.cancel()
    await adapter._on_approval_decision({"approval_id": "req1", "decision": "approve"})
    await adapter._expire_call_approval("req1")
    await asyncio.sleep(0.05)
    said = [(m["decision"], m["by"]) for m in frames(fake, "approval.resolved")]
    assert said == ([("deny", "timeout")] if surface == "text" else [])


@pytest.mark.parametrize("surface, budget", [(None, 160), ("text", 200)])
async def test_hermes_may_measure_the_card_on_its_own_thread(linked, monkeypatch, surface, budget):
    """A newer Hermes asks what fits on its agent thread, which has no event loop."""
    adapter, fake, events = linked

    def measured():
        return adapter._exec_approval_cmd_budget("", False)

    assert await asyncio.to_thread(measured) == 160  # no turn at all
    event = await turn(fake, events, "Clean up", surface=surface, turn_id="t45")
    await adapter.on_processing_start(event)
    assert await asyncio.to_thread(measured) == budget
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert adapter._current is None and list(adapter._awaiting) == ["ch_1/t45"]
    adapter._awaiting["ch_1/t45"] = float("-inf")  # past its time: only the loop may give it up
    assert await asyncio.to_thread(measured) == budget
    assert list(adapter._awaiting) == ["ch_1/t45"]


async def test_a_card_that_could_not_be_sent_is_not_left_waiting(linked, gate, monkeypatch):
    adapter, fake, _ = linked
    await typed_run(linked)
    gate.ask("req1")

    async def lost(turn, events):
        return False

    monkeypatch.setattr(adapter, "_emit", lost)
    assert not (await adapter._send_exec_approval_prompt(approval())).success
    assert await ask_transport("req2") is None
    assert adapter._approvals == {}


async def test_a_hermes_without_the_newer_pieces_still_shows_the_card(linked, gate, monkeypatch):
    adapter, fake, _ = linked
    import gateway.platforms.base_exec_approval as shared
    import tools.approval

    monkeypatch.delattr(tools.approval, "observe_gateway_settle")
    monkeypatch.delattr(shared, "approval_timeout_seconds")
    await typed_run(linked)
    gate.ask("req1")
    assert (await adapter._send_exec_approval_prompt(approval())).success
    await decide(fake, "req1", "approve")
    assert frames(fake, "approval.required")[0]["expires_in_s"] == 300


async def test_a_card_about_something_else_than_a_command_does_not_call_it_one(linked, gate):
    adapter, fake, _ = linked
    await typed_run(linked)
    gate.ask("req1")
    prompt = approval(command="Every day at 9: check the build", description="Every day at 9: check the build")
    prompt.kind = "schedule"  # a newer Hermes sets it; here it is only an attribute
    await adapter._send_exec_approval_prompt(prompt)
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    (card,) = frames(fake, "approval.required")
    assert (card["title"], card["action"]) == ("Hermes needs your OK", "other")
    assert card["description"] == "Every day at 9: check the build"


@pytest.mark.parametrize("decision, answer", [("approve", "approve"), ("deny", "deny"), (None, "deny")])
async def test_with_phone_approvals_on_a_typed_turn_asks_on_its_own_card(linked, monkeypatch, decision, answer):
    adapter, fake, _ = linked
    await typed_run(linked)
    asking = ask_transport("req1", timeout_s=0.4 if decision is None else 45)
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    (card,) = frames(fake, "approval.required")
    assert card["description"] == "rm -rf build\n\nWhy: Deletes files"
    assert card["expires_in_s"] == (10 if decision is None else 45)
    if decision is not None:
        await decide(fake, "req1", decision)
    assert await asking == answer
    await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    (closed,) = frames(fake, "approval.resolved")
    assert (closed["decision"], closed["by"]) == (answer, "timeout" if decision is None else "owner")


async def test_with_phone_approvals_on_a_long_or_second_request_goes_to_the_phone_card(linked):
    adapter, fake, _ = linked
    await typed_run(linked)
    assert await ask_transport("req1", command="x" * 201) is None
    first = ask_transport("req2")
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    again = ask_transport("req2")  # the same request: the same card and answer
    assert await ask_transport("req3") is None
    await decide(fake, "req2", "approve")
    assert [await first, await again] == ["approve", "approve"]
    assert [c["approval_id"] for c in frames(fake, "approval.required")] == ["req2"]


async def test_hermes_giving_up_on_a_transport_request_closes_its_typed_card(linked):
    import approval_transport

    adapter, fake, _ = linked
    await typed_run(linked)
    asking = ask_transport("req1", timeout_s=30)
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    approval_transport._on_post_approval_response(request_id="req1", choice="transport_interrupted")
    assert await asyncio.wait_for(asking, 2) == "deny"
    await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    (closed,) = frames(fake, "approval.resolved")
    assert (closed["decision"], closed["by"]) == ("deny", "cancelled")
    approval_transport._cancelled.clear()


async def test_a_dropped_link_hands_a_typed_transport_request_to_the_phone_card(linked):
    adapter, fake, _ = linked
    await typed_run(linked)
    asking = ask_transport("req1", timeout_s=30)
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    adapter._drop_open_turns()
    assert await asyncio.wait_for(asking, 2) is None


async def test_a_cancelled_typed_turn_denies_what_it_asked(linked):
    adapter, fake, _ = linked
    await typed_run(linked)
    asking = ask_transport("req1", timeout_s=30)
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    await fake.agent({"type": "turn.cancel", "turn_id": "t40", "reason": "superseded"})
    assert await asyncio.wait_for(asking, 2) == "deny"
    assert adapter._approvals == {}


def waits(fake, turn_id="t40"):
    return [m for m in frames(fake, "activity", turn_id) if m.get("kind") == "waiting"]


async def hold(linked, monkeypatch, request_id="req1"):
    """A phone card for the typed turn starts waiting; returns the task that keeps the turn open."""
    adapter, fake, _ = linked
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.05)
    await typed_run(linked)
    await asyncio.to_thread(twring_calls.hold_turn, TWRING_SESSION, request_id)
    await until(lambda: len(waits(fake)) >= 2)
    return adapter._holds[request_id][1]


async def stays_quiet(fake, beat):
    await until(beat.done)
    before = len(waits(fake))
    await asyncio.sleep(0.2)
    assert len(waits(fake)) == before


async def test_a_phone_card_keeps_its_typed_turn_open_until_it_is_settled(linked, monkeypatch):
    adapter, fake, _ = linked
    beat = await hold(linked, monkeypatch)
    assert {m["label"] for m in waits(fake)} == {"Waiting for your OK"}
    adapter._last_activity["ch_1/t40"] = 0
    await adapter.send_typing("owner")  # "Working…" would hide what it waits for
    assert all(m["kind"] == "waiting" for m in frames(fake, "activity"))
    await asyncio.to_thread(twring_calls.release_turn, "req1")
    await stays_quiet(fake, beat)
    assert adapter._holds == {} and beat not in adapter._tasks
    await adapter.send_typing("owner")
    await fake.wait_for(lambda m: m["type"] == "activity" and m.get("kind") == "working")


@pytest.mark.parametrize("end", ["cancel", "close", "drop", "settled", "disconnect"])
async def test_a_turn_that_ends_leaves_nothing_saying_it_waits(linked, monkeypatch, end):
    adapter, fake, _ = linked
    beat = await hold(linked, monkeypatch)
    if end == "cancel":
        await fake.agent({"type": "turn.cancel", "turn_id": "t40", "reason": "superseded"})
    elif end == "close":
        await fake.send({"type": "channel.close", "channel": "ch_1"})
    elif end == "drop":
        await fake.socket.close(code=1011)
    elif end == "settled":
        await asyncio.to_thread(twring_calls.request_settled, "req1", "cancelled")
    else:
        await adapter.disconnect()
    await stays_quiet(fake, beat)
    assert adapter._holds == {} and beat not in adapter._tasks


async def test_another_platform_is_never_held(linked, monkeypatch):
    adapter, fake, events = linked
    await typed_run(linked)
    twring_calls.hold_turn("agent:main:telegram:dm:42", "req2")
    await asyncio.sleep(0.05)
    assert adapter._holds == {} and frames(fake, "activity") == []


async def test_a_call_says_that_a_request_waits_in_the_chat(linked, monkeypatch):
    """Not a word would tell the caller that Hermes waits for them (seen live on 2026-12-30)."""
    adapter, fake, events = linked
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.05)
    await adapter.on_processing_start(await turn(fake, events, "Clean up", turn_id="t41"))
    await asyncio.to_thread(twring_calls.hold_turn, TWRING_SESSION, "req1")
    await until(lambda: len(waits(fake, "t41")) >= 2)
    assert {m["label"] for m in waits(fake, "t41")} == {"Waiting for your OK in the chat"}
    beat = adapter._holds["req1"][1]
    await fake.agent({"type": "turn.cancel", "turn_id": "t41", "reason": "superseded"})
    await until(beat.done)
    assert adapter._holds == {}
    await asyncio.to_thread(twring_calls.release_turn, "req1")
    await until(lambda: adapter._on_phone_card == set())


async def talk_on(linked):
    """What happened on 2026-12-30: the caller goes on talking, so t1 is stopped, and t2 runs."""
    adapter, fake, events = linked
    first = await turn(fake, events, "Look up", turn_id="t1")
    await adapter.on_processing_start(first)
    await fake.agent({"type": "turn.cancel", "turn_id": "t1", "reason": "superseded"})
    await until(lambda: any(e.text == "/stop" for e in events))
    stop = next(e for e in events if e.text == "/stop")
    await adapter.send("owner", "Stopped.", reply_to=stop.message_id)
    await adapter.on_processing_complete(first, ProcessingOutcome.CANCELLED)
    second = await turn(fake, events, "Look up the numbers", turn_id="t2")
    await adapter.on_processing_start(second)
    return second


LONG_COMMAND = "python3 - <<'EOF'\n" + "print('x')\n" * 35 + "EOF"


@pytest.mark.parametrize("loaded_again", [False, True])
async def test_a_request_after_the_caller_went_on_talking_is_asked_on_the_call(linked, loaded_again):
    """Also when Hermes has loaded the plugin's modules again meanwhile, as it does when any plugin
    is installed or turned on: the new copy's transport asks on the link the first copy made."""
    adapter, fake, _ = linked
    await talk_on(linked)
    calls = load_again("twring_calls") if loaded_again else twring_calls
    assert (calls is twring_calls) != loaded_again
    asking = asyncio.create_task(asyncio.to_thread(calls.ask_in_call, TWRING_SESSION, "req1", LONG_COMMAND, "heredoc", 5))
    await fake.wait_for(lambda m: m["type"] == "approval.required" and m["turn_id"] == "t2")
    await decide(fake, "req1", "approve", "t2")
    assert await asking == "approve"


async def test_the_log_says_why_a_request_is_not_asked_on_the_call_and_never_what_it_asks(linked, caplog):
    adapter, fake, _ = linked
    await talk_on(linked)
    caplog.set_level("INFO")
    asked = await asyncio.to_thread(twring_calls.ask_in_call, TWRING_SESSION, "req1", "SECRET" * 100, "SECRET", 5)
    assert asked is None and frames(fake, "approval.required") == []
    assert "not the call: it is too long for a call" in caplog.text and "SECRET" not in caplog.text


async def test_a_call_request_that_could_not_be_sent_does_not_wait_in_silence(linked, monkeypatch):
    adapter, _, _ = linked
    await talk_on(linked)

    async def lost(*args):
        return False

    monkeypatch.setattr(adapter, "_emit", lost)
    assert await asyncio.to_thread(twring_calls.ask_in_call, TWRING_SESSION, "req1", "rm x", "", 60) is None
    assert adapter._approvals == {}


async def test_a_calls_approval_frames_are_exactly_as_before(linked, gate):
    """Only typed turns changed: every frame a call's approval sends is pinned here, both ways."""
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", turn_id="t42")
    await adapter.on_processing_start(event)
    long = "x" * 100
    for request_id in ("req1", "req2", "req3"):
        gate.ask(request_id)
    await adapter._send_exec_approval_prompt(approval("req1"))
    await decide(fake, "req1", "approve", "t42")
    await adapter._send_exec_approval_prompt(approval("req2", command=long, description=""))
    assert gate.waiting["req2"] == []  # nothing watches it: a call says nothing when Hermes gives up
    await adapter._send_exec_approval_prompt(approval("req3", command="x" * 900, choices=("deny",)))
    asking = ask_transport("req4", command=long)
    await fake.wait_for(lambda m: m.get("approval_id") == "req4")
    twring_calls.hold_turn(TWRING_SESSION, "req4")
    twring_calls.request_settled("req4", "cancelled")
    await decide(fake, "req4", "deny", "t42")
    assert await asking == "deny"
    assert await ask_transport("req5", timeout_s=0.1) == "deny"
    await fake.wait_for(lambda m: m["type"] == "approval.resolved" and m["approval_id"] == "req5")
    ids = [{"event_id": f"t42-{n}", "turn_id": "t42", "seq": n} for n in range(10)]
    cut = "Run: " + "x" * 74 + "…"
    assert [m for m in fake.agent_frames() if m.get("turn_id") == "t42"] == [
        {"type": "approval.required", **ids[0], "approval_id": "req1", "action": "run_command",
         "title": "Run: rm -rf build", "description": "Deletes files"},
        {"type": "approval.resolved", **ids[1], "approval_id": "req1", "decision": "approve", "by": "owner"},
        {"type": "approval.required", **ids[2], "approval_id": "req2", "action": "run_command", "title": cut},
        {"type": "text.start", **ids[3], "message_id": "t42-m"},
        {"type": "text.delta", **ids[4], "message_id": "t42-m",
         "delta": "\n\nHermes wants to run a command that is too long to show here, so it can only be "
                  "declined from the phone. Approve it at the computer if you want it to run."},
        {"type": "approval.required", **ids[5], "approval_id": "req4", "action": "run_command",
         "title": cut, "description": "Deletes files"},
        {"type": "approval.resolved", **ids[6], "approval_id": "req4", "decision": "deny", "by": "owner"},
        {"type": "approval.required", **ids[7], "approval_id": "req5", "action": "run_command",
         "title": "Run: rm -rf build", "description": "Deletes files"},
        {"type": "approval.resolved", **ids[8], "approval_id": "req5", "decision": "deny", "by": "timeout"},
    ]
    assert adapter._exec_approval_cmd_budget("", False) == 160


@pytest.mark.parametrize(
    "server_features, command",
    [(None, "rm -rf build"), (["approval_detail"], "rm -rf build " + "x" * 5000)],
    indirect=["server_features"], ids=["short", "long"],
)
@pytest.mark.parametrize("outcome", ["approve", "deny", "timeout"])
async def test_hermes_itself_waits_for_the_typed_card(linked, monkeypatch, command, outcome):
    """Hermes's real approval wait and card template: only the tap grants, and only once."""
    try:
        from tools import approval_context as context
        from tools.approval_gateway_wait import _await_gateway_decision
    except ImportError:  # moved in newer Hermes
        from approval import context
        from approval.gateway_wait import _await_gateway_decision

    adapter, fake, _ = linked
    monkeypatch.setattr(context, "_get_approval_timeout", lambda: 1 if outcome == "timeout" else 20)
    await typed_run(linked, app_features=["approval_detail"])
    loop = asyncio.get_running_loop()

    def notify(data):
        sending = adapter.send_exec_approval(
            "owner", data["command"], TWRING_SESSION, description=data["description"], request_id=data["request_id"]
        )
        assert asyncio.run_coroutine_threadsafe(sending, loop).result(5).success

    data = {"command": command, "description": "Deletes files", "pattern_key": "rm", "pattern_keys": ["rm"]}
    waiting = asyncio.create_task(asyncio.to_thread(_await_gateway_decision, TWRING_SESSION, notify, data))
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    (card,) = frames(fake, "approval.required")
    assert card.get("detail", card["description"]) == f"{command}\n\nWhy: Deletes files"
    assert card["expires_in_s"] == (10 if outcome == "timeout" else 20)
    if outcome != "timeout":
        await decide(fake, card["approval_id"], outcome)
    decision = await asyncio.wait_for(waiting, 10)
    assert decision["choice"] == {"approve": "once", "deny": "deny", "timeout": None}[outcome]
    await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    await asyncio.sleep(0.05)
    (closed,) = frames(fake, "approval.resolved")
    assert closed["decision"] == ("approve" if outcome == "approve" else "deny")
    assert closed["by"] == ("timeout" if outcome == "timeout" else "owner")


# ── Requests too long for their card (`approval_detail`) ──────────────────────────────────────

LONG = "rsync -a --delete /srv/site/ \u2014 " + "x" * 700
DETAIL = ["scoped_sessions", "approval_detail"]
server_takes_detail = pytest.mark.parametrize("server_features", [DETAIL], indirect=True, ids=["long"])


async def long_run(linked, turn_id="t40"):
    """A typed turn from an app that can show a long request."""
    return await typed_run(linked, turn_id, app_features=["approval_detail"])


async def long_card(linked, gate, request_id="req1"):
    adapter, fake, _ = linked
    gate.ask(request_id)
    assert (await adapter.send_exec_approval(
        "owner", LONG, TWRING_SESSION, description="recursive delete", request_id=request_id
    )).success
    await fake.wait_for(lambda m: m["type"] == "approval.required" and m["approval_id"] == request_id)


@pytest.fixture
def real_template(monkeypatch):
    """Hermes's own card template, whose Deny-only mark needs its real queue."""
    import tools.approval

    monkeypatch.setattr(tools.approval, "restrict_gateway_approval_card_to_deny", lambda *a, **k: None)
    with contextlib.suppress(ImportError):
        import approval.gate

        monkeypatch.setattr(approval.gate, "restrict_gateway_approval_card_to_deny", lambda *a, **k: None)


@server_takes_detail
@pytest.mark.parametrize("returned", [True, False])
async def test_a_cancelled_turn_leaves_no_long_request_to_approve(linked, gate, real_template, returned):
    """Also when Hermes had already returned from the turn, so that nothing is stopped: a later typed
    `/approve` must not allow what the closed card asked."""
    adapter, fake, _ = linked
    event = await long_run(linked)
    if returned:
        await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    await long_card(linked, gate)
    await fake.agent({"type": "turn.cancel", "turn_id": "t40", "reason": "superseded"})
    await until(lambda: gate.answers)
    assert gate.answers == [(TWRING_SESSION, "deny", "req1")]
    assert adapter._approvals == {} and adapter._card_at == {}
    # A tap already on its way grants nothing.
    await fake.agent({"type": "approval.decision", "turn_id": "t40", "approval_id": "req1", "decision": "approve"})
    await asyncio.sleep(0.05)
    assert gate.answers == [(TWRING_SESSION, "deny", "req1")]


@server_takes_detail
@pytest.mark.parametrize("decision, choice", [("approve", "once"), ("deny", "deny")])
async def test_a_long_request_is_a_card_with_its_whole_text(linked, gate, real_template, decision, choice):
    adapter, fake, _ = linked
    await long_run(linked)
    await long_card(linked, gate)
    (card,) = frames(fake, "approval.required")
    assert card["detail"] == LONG + "\n\nWhy: recursive delete"  # the em dash too: it is what runs
    assert (card["title"], card["description"]) == ("Run a command", "recursive delete")
    assert frames(fake, "text.delta") == []  # and not a second time in the chat
    await decide(fake, "req1", decision)
    assert gate.answers == [(TWRING_SESSION, choice, "req1")]


@pytest.mark.parametrize(
    "server_features, app",
    [(DETAIL, None), (DETAIL, ["other"]), (DETAIL, "approval_detail"), (None, ["approval_detail"]),
     ("approval_detail", ["approval_detail"])],
    indirect=["server_features"], ids=["app says nothing", "app says other", "bad app", "server says nothing", "bad server"],
)
async def test_unless_server_and_app_say_so_a_long_request_goes_as_before(linked, gate, real_template, app):
    adapter, fake, _ = linked
    await typed_run(linked, **({} if app is None else {"app_features": app}))
    gate.ask("req1")
    assert not (await adapter.send_exec_approval("owner", LONG, TWRING_SESSION, request_id="req1")).success
    await fake.wait_for(lambda m: m["type"] == "text.delta")
    assert frames(fake, "approval.required") == [] and list(adapter._in_words) == ["req1"]
    assert await ask_transport("req2", command=LONG) is None
    assert adapter._exec_approval_cmd_budget("", False) == 200


@server_takes_detail
@pytest.mark.parametrize("command, card, apart", [("x" * 200, 1, 0), ("`" * 300, 1, 0), ("x" * 19_000, 1, 0),
                                                  ("x" * 20_001, 0, 1), ("\u4e00" * 16_001, 0, 1)],
                         ids=["short", "marks", "long", "over", "bytes over"])
async def test_a_request_over_the_limit_goes_as_before(linked, gate, real_template, command, card, apart):
    adapter, fake, _ = linked
    await long_run(linked)
    gate.ask("req1")
    result = await adapter.send_exec_approval("owner", command, TWRING_SESSION, description="", request_id="req1")
    await asyncio.sleep(0.1)
    assert result.success is bool(card) and len(frames(fake, "approval.required")) == card
    assert bool(frames(fake, "text.delta")) is bool(apart)


@server_takes_detail
async def test_a_reconnect_to_an_older_server_forgets_what_the_last_one_took(linked):
    adapter, fake, _ = linked
    assert twring_calls.takes_detail(TOKEN, "agent:main:telegram:dm:42")
    assert not twring_calls.takes_detail("cct_other", "agent:main:telegram:dm:42")
    fake.ready = {}
    fake.connected.clear()
    await fake.socket.close(code=1012)
    await until(lambda: not adapter._server_takes_detail)
    assert not twring_calls.takes_detail(TOKEN, "agent:main:telegram:dm:42")
    await asyncio.wait_for(fake.connected.wait(), 5)
    await asyncio.sleep(0.05)
    assert not twring_calls.takes_detail(TOKEN, "agent:main:telegram:dm:42")


@server_takes_detail
async def test_a_call_never_carries_a_long_request(linked, gate):
    adapter, fake, events = linked
    event = await turn(fake, events, "Clean up", turn_id="t42", app_features=["approval_detail"])
    await adapter.on_processing_start(event)
    assert not twring_calls.takes_detail(TOKEN, TWRING_SESSION)
    assert twring_calls.takes_detail(TOKEN, "agent:main:telegram:dm:42")  # that one asks on the phone
    assert await ask_transport("req1", command=LONG) is None
    assert adapter._exec_approval_cmd_budget("", False) == 160
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await until(lambda: twring_calls.takes_detail(TOKEN, TWRING_SESSION))  # hung up: the phone card
    assert frames(fake, "approval.required") == []


@server_takes_detail
async def test_a_long_card_can_not_be_allowed_by_typing_but_can_be_denied(linked, gate, unread, real_template):
    adapter, fake, _ = linked
    await long_run(linked)
    await long_card(linked, gate)
    await control(fake, "/approve")
    assert await answered(fake) == ("completed", twring.SHOW_ALL_FIRST)
    assert gate.answers == [] and frames(fake, "approval.resolved") == []
    await control(fake, "/deny", "c2")
    await answered(fake, "c2")
    assert gate.answers == [(TWRING_SESSION, "deny", "req1")]
    await card(linked, gate, "req2")  # a short one after it is typed as before
    await control(fake, "/approve", "c3")
    await answered(fake, "c3")
    assert gate.answers[1:] == [(TWRING_SESSION, "once", "req2")]


@server_takes_detail
@pytest.mark.parametrize("command, end", [("/approve", "approve"), ("/deny", "deny")])
async def test_a_long_request_the_transport_holds_is_the_same_card(linked, unread, command, end):
    adapter, fake, _ = linked
    await long_run(linked)
    asking = ask_transport("req1", command=LONG)
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    await until(lambda: "req1" in adapter._card_at)
    (shown,) = frames(fake, "approval.required")
    assert shown["detail"] == LONG + "\n\nWhy: Deletes files" and shown["description"] == "Deletes files"
    await control(fake, command)
    if end == "approve":
        assert (await answered(fake))[1] == twring.SHOW_ALL_FIRST and not asking.done()
        await decide(fake, "req1", "approve")  # the phone's Allow, under the whole text
    assert await asking == end


@server_takes_detail
@pytest.mark.parametrize("end", ["timeout", "elsewhere", "stop", "drop", "cancel"])
async def test_a_long_card_ends_like_any_other_and_silence_never_allows(linked, gate, monkeypatch, real_template, end):
    monkeypatch.setattr(twring, "CHOICE_S", 0.1)
    adapter, fake, events = linked
    await long_run(linked)
    await long_card(linked, gate)
    if end == "timeout":
        gate.end("req1", "timeout")
    elif end == "elsewhere":
        gate.end("req1", "resolved")
    elif end == "stop":
        await control(fake, "/stop")
    elif end == "drop":
        await fake.socket.close(code=1012)
    else:
        await fake.agent({"type": "turn.cancel", "turn_id": "t40", "reason": "superseded"})
        gate.end("req1", "interrupted")  # as Hermes's own /stop does
    await until(lambda: "req1" not in adapter._approvals)
    assert all(choice == "deny" for _, choice, _ in gate.answers)
    if end not in ("drop", "cancel"):
        await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    assert all(m["decision"] == "deny" for m in frames(fake, "approval.resolved"))


@server_takes_detail
async def test_the_app_too_old_answer_ends_in_hermes_own_words_once(linked, gate, unread, monkeypatch, real_template):
    """Phone approvals on, an app without the feature: 409, then Hermes's own prompt asks, one time."""
    import approval_transport as transport
    from hermes_cli.approval_transport import ApprovalRequest

    adapter, fake, _ = linked
    await typed_run(linked)
    posts = []

    def handle(request):
        posts.append(json.loads(request.content))
        return httpx.Response(409, json={"error": {"code": "approval_needs_app_update", "message": "no"}})

    monkeypatch.setattr(transport, "settings", lambda: (adapter._server, TOKEN))
    monkeypatch.setattr(transport, "session_for_request", lambda request_id: TWRING_SESSION)
    monkeypatch.setattr(transport, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(handle)))
    request = ApprovalRequest.create(
        command=LONG, description="recursive delete", pattern_key="p", pattern_keys=("p",), session_key=TWRING_SESSION,
        surface="gateway", allow_session=False, allow_permanent=False, timeout_seconds=60,
    )
    with pytest.raises(transport.TransportDeclined):
        await asyncio.to_thread(lambda: asyncio.run(transport.present(request)))
    assert [post["detail"] for post in posts] == [LONG + "\n\nWhy: recursive delete"]
    assert frames(fake, "approval.required") == [] and adapter._holds == {} and adapter._approvals == {}
    await in_words(linked, gate, command=LONG)
    await control(fake, "/approve")
    assert (await answered(fake))[1] == "Approved, once."


def answer_http(monkeypatch, adapter, handler):
    """Answers the adapter's HTTPS calls to Twring with `handler`."""
    monkeypatch.setattr(adapter, "_http", httpx.AsyncClient(transport=httpx.MockTransport(handler)))


async def test_a_proactive_send_returns_the_real_message_id(linked, monkeypatch):
    adapter, _, _ = linked
    answer_http(monkeypatch, adapter, lambda request: httpx.Response(201, json={"message_id": MESSAGE_ID, "delivery": "push"}))
    result = await adapter.send("owner", "Backup finished.")
    assert result.success and result.message_id == MESSAGE_ID


async def test_a_missing_message_id_is_never_invented(linked, monkeypatch):
    adapter, _, _ = linked
    answer_http(monkeypatch, adapter, lambda request: httpx.Response(201, json={"delivery": "push"}))
    result = await adapter.send("owner", "Backup finished.")
    assert result.success and result.message_id is None


PNG = b"\x89PNG\r\n\x1a\n" + b"p" * 20
FILE_TYPES = {"jpg": "image/jpeg", "png": "image/png", "pdf": "application/pdf", "csv": "text/csv", "txt": "text/plain"}


@pytest.fixture
def chat_files(linked, monkeypatch, tmp_path):
    """Files waiting on the fake Twring: `offer(name, body)` gives the attachment for a turn. `gate`
    holds every download while it is cleared. Hermes saves into a folder of the test's own."""
    from gateway.platforms import base

    adapter, _, _ = linked
    monkeypatch.setattr(base, "get_image_cache_dir", lambda: tmp_path)
    monkeypatch.setattr(base, "get_document_cache_dir", lambda: tmp_path)

    class Files:
        folder = tmp_path
        gate = asyncio.Event()
        asked: list[str] = []
        bodies: dict[str, bytes] = {}

        def offer(self, name, body, *, gone=False, expires_at="2099-01-01T00:00:00.000Z"):
            file_id = "fil_" + "abcdefghij"[len(self.bodies)] * 20
            self.bodies[file_id] = b"" if gone else body
            return {
                "id": file_id, "name": name, "mime_type": FILE_TYPES[name.rsplit(".", 1)[1]],
                "size_bytes": len(body), "url": f"{adapter._server}/v1/files/{file_id}?exp=1&sig=s",
                "expires_at": expires_at,
            }

    files = Files()
    files.gate.set()
    files.asked, files.bodies = [], {}

    async def answer(request):
        file_id = request.url.path.rsplit("/", 1)[1]
        files.asked.append(file_id)
        await files.gate.wait()
        body = files.bodies[file_id]
        return httpx.Response(200, content=body) if body else httpx.Response(404)

    answer_http(monkeypatch, adapter, answer)
    return files


async def send_files(fake, turn_id, text, attachments):
    await fake.agent({
        "type": "user.turn", "session_id": "s1", "turn_id": turn_id, "text": text, "surface": "text",
        "attachments": attachments, "started_at": "x", "committed_at": "x"})


async def until(predicate):
    async def poll():
        while not predicate():
            await asyncio.sleep(0.01)

    await asyncio.wait_for(poll(), 3.0)


async def test_a_photo_a_pdf_and_two_files_reach_hermes_with_their_names(linked, chat_files):
    from pathlib import Path

    adapter, fake, events = linked
    bodies = {"beach.png": PNG, "bill.pdf": b"%PDF-1.7", "sums.csv": b"a,b", "../note.txt": b"hello"}
    await send_files(fake, "f1", "What are these?", [chat_files.offer(n, b) for n, b in bodies.items()])
    await until(lambda: events)
    [event] = events
    assert event.text == f"[Twring message]\nWhat are these?"
    assert event.message_id == "ch_1/f1" and event.message_type.value == "photo"
    assert event.media_types == ["image/png", "application/pdf", "text/csv", "text/plain"]
    assert event.media_filenames == ["beach.png", "bill.pdf", "sums.csv", ".._note.txt"]
    assert event.media_text_inlined == [False] * 4
    assert [Path(path).read_bytes() for path in event.media_urls] == list(bodies.values())
    assert all(Path(path).parent == chat_files.folder for path in event.media_urls)
    await until(lambda: not adapter._opening and not adapter._intakes)


async def test_one_file_that_fails_still_delivers_the_text_and_names_it(linked, chat_files):
    _, fake, events = linked
    good, gone = chat_files.offer("a.txt", b"hello"), chat_files.offer("b.pdf", b"%PDF", gone=True)
    not_an_image = chat_files.offer("c.png", b"<html>")
    await send_files(fake, "f1", "Look", [gone, good, not_an_image, {"id": "x"}])
    await until(lambda: events)
    assert events[0].text == (
        "[Twring message]\nLook\n[Twring: b.pdf could not be opened.]\n[Twring: c.png could not be opened.]"
        "\n[Twring: 1 attached file could not be opened.]"
    )
    assert events[0].media_filenames == ["a.txt"] and events[0].message_type.value == "document"


async def test_an_expired_link_is_named_as_expired(linked, chat_files):
    _, fake, events = linked
    late = chat_files.offer("a.pdf", b"%PDF", gone=True, expires_at="2020-01-01T00:00:00.000Z")
    await send_files(fake, "f1", "Look", [late])
    await until(lambda: events)
    assert "a.pdf could not be opened: its link expired. Ask your owner to send it again." in events[0].text
    # Every file failed: Hermes still gets the words, as a plain message.
    assert events[0].media_urls == [] and events[0].message_type.value == "text"


async def test_a_turn_cancelled_while_files_download_never_reaches_hermes(linked, chat_files):
    adapter, fake, events = linked
    first, second = chat_files.offer("a.txt", b"one"), chat_files.offer("b.txt", b"two")
    await send_files(fake, "f1", "Look", [first])
    await until(lambda: events)
    kept = list(chat_files.folder.iterdir())
    events.clear()
    real_open = adapter._open_file

    async def hold_the_second(file, timeout_s):
        if file.name == "b.txt":
            chat_files.gate.clear()
        return await real_open(file, timeout_s)

    adapter._open_file = hold_the_second
    await send_files(fake, "f2", "Look", [first, second])
    await until(lambda: chat_files.asked[-1] == second["id"])
    assert len(list(chat_files.folder.iterdir())) == 2
    await fake.agent({"type": "turn.cancel", "turn_id": "f2", "reason": "superseded"})
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "f2")
    chat_files.gate.set()
    await until(lambda: not adapter._intakes)
    assert events == [] and "ch_1/f2" not in adapter._turns
    assert next(m for m in fake.agent_frames() if m["type"] == "done")["status"] == "cancelled"
    assert list(chat_files.folder.iterdir()) == kept
    # The next message is not held up by the cancelled one.
    assert (await turn(fake, events, "Never mind", surface="text", turn_id="f3")).text.endswith("Never mind")


async def test_cancelling_a_waiting_turn_keeps_the_others_in_order(linked, chat_files):
    adapter, fake, events = linked
    chat_files.gate.clear()
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one")])
    await send_files(fake, "f2", "two", [chat_files.offer("b.txt", b"two")])
    await send_files(fake, "f3", "three", [])
    await until(lambda: len(adapter._opening) == 3)
    await fake.agent({"type": "turn.cancel", "turn_id": "f2", "reason": "superseded"})
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "f2")
    await asyncio.sleep(0.05)
    assert events == []
    chat_files.gate.set()
    await until(lambda: len(events) == 2)
    assert [e.message_id for e in events] == ["ch_1/f1", "ch_1/f3"]
    assert len(chat_files.asked) == 1


async def test_a_later_turn_waits_behind_one_still_downloading(linked, chat_files):
    _, fake, events = linked
    chat_files.gate.clear()
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one")])
    await send_files(fake, "f2", "two", [chat_files.offer("b.txt", b"two")])
    await send_files(fake, "f3", "three", [])
    # A call never waits for a chat download.
    call = await turn(fake, events, "Hello?", turn_id="f4")
    assert events == [call]
    chat_files.gate.set()
    await until(lambda: len(events) == 4)
    assert [e.message_id for e in events[1:]] == ["ch_1/f1", "ch_1/f2", "ch_1/f3"]


async def test_a_slow_download_keeps_the_turn_alive_and_pings_answered(linked, chat_files, monkeypatch):
    adapter, fake, events = linked
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.05)
    chat_files.gate.clear()
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one")])
    await fake.agent({"type": "ping", "id": "p9"})
    await fake.wait_for(lambda m: m == {"type": "pong", "id": "p9"})

    def beats():
        return [m for m in fake.agent_frames() if m["type"] == "activity" and m["turn_id"] == "f1"]

    await until(lambda: len(beats()) >= 3)
    assert events == [] and beats()[0]["label"] == "Opening your files…"
    chat_files.gate.set()
    await until(lambda: events)
    await asyncio.sleep(0.05)
    count = len(beats())
    await asyncio.sleep(0.2)
    assert len(beats()) == count


async def test_files_that_take_too_long_do_not_hold_the_message_back(linked, chat_files, monkeypatch):
    _, fake, events = linked
    monkeypatch.setattr(twring, "OPEN_FILES_S", 0.1)
    chat_files.gate.clear()
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one"), chat_files.offer("b.txt", b"two")])
    await until(lambda: events)
    assert events[0].text.count("could not be opened") == 2


async def test_a_repeated_turn_frame_downloads_nothing_twice(linked, chat_files):
    _, fake, events = linked
    chat_files.gate.clear()
    file = chat_files.offer("a.txt", b"one")
    await send_files(fake, "f1", "one", [file])
    await send_files(fake, "f1", "one", [file])
    chat_files.gate.set()
    await until(lambda: events)
    await send_files(fake, "f1", "one", [file])
    await asyncio.sleep(0.1)
    assert len(events) == 1 and len(chat_files.asked) == 1


async def test_a_notice_during_a_download_is_its_own_message_not_the_answer(linked, chat_files, monkeypatch):
    adapter, fake, _ = linked
    delivered = []

    async def fake_deliver(http, server, token, content, *, ring, exact):
        delivered.append(content)
        return {"success": True, "message_id": MESSAGE_ID}

    monkeypatch.setattr(twring, "deliver", fake_deliver)
    chat_files.gate.clear()
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one")])
    await until(lambda: chat_files.asked)
    await adapter.send("owner", "Gateway restarting.")
    assert delivered == ["Gateway restarting."]


async def test_a_link_that_drops_during_a_download_still_gets_the_answer_into_the_chat(linked, chat_files, monkeypatch):
    adapter, fake, events = linked
    posted = []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin, turn_id))
        return Posted(MESSAGE_ID, "push")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    chat_files.gate.clear()
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one")])
    await until(lambda: chat_files.asked)
    adapter._drop_open_turns()
    chat_files.gate.set()
    await until(lambda: events)
    await adapter.on_processing_start(events[0])
    await adapter.send("owner", "It says one.", reply_to=events[0].message_id)
    await adapter.on_processing_complete(events[0], ProcessingOutcome.SUCCESS)
    assert posted == [("It says one.", "text_turn", "f1")]


async def test_disconnecting_during_a_download_forgets_the_turn(linked, chat_files):
    adapter, fake, events = linked
    chat_files.gate.clear()
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one")])
    await send_files(fake, "f2", "two", [])
    await until(lambda: chat_files.asked and len(adapter._opening) == 2)
    await adapter.disconnect()
    await until(lambda: not adapter._intakes)
    assert events == [] and not adapter._turns and not adapter._opening and not adapter._orphan_text


async def test_files_on_a_call_turn_are_left_alone(linked, chat_files):
    _, fake, events = linked
    await fake.agent({
        "type": "user.turn", "session_id": "s1", "turn_id": "f1", "text": "Hi", "surface": "call",
        "attachments": [chat_files.offer("a.txt", b"one")], "started_at": "x", "committed_at": "x"})
    await until(lambda: events)
    assert events[0].text == "Hi" and events[0].media_urls == [] and chat_files.asked == []


async def test_a_turn_hermes_refuses_after_a_download_ends_as_failed(linked, chat_files, monkeypatch):
    adapter, fake, _ = linked

    async def broken(event):
        raise RuntimeError("no session")

    monkeypatch.setattr(adapter, "handle_message", broken)
    await send_files(fake, "f1", "one", [chat_files.offer("a.txt", b"one")])
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "f1")
    assert next(m for m in fake.agent_frames() if m["type"] == "done")["status"] == "failed"
    assert adapter._turns == {}


async def test_a_turn_stopped_just_as_its_last_file_lands_never_reaches_hermes(linked, chat_files):
    adapter, fake, events = linked
    real_open = adapter._open_file

    async def stopped_meanwhile(file, timeout_s):
        path = await real_open(file, timeout_s)
        # Python 3.11 can lose a cancel that arrives in the same moment as the download's end.
        adapter._turns["ch_1/f1"].finish("cancelled")
        return path

    adapter._open_file = stopped_meanwhile
    await send_files(fake, "f1", "Look", [chat_files.offer("a.txt", b"one")])
    await until(lambda: chat_files.asked and not adapter._intakes)
    assert events == [] and list(chat_files.folder.iterdir()) == []


async def hang_up_before_a_word(adapter, fake, events, turn_id):
    event = await turn(fake, events, "How much disk is free?", turn_id=turn_id)
    await adapter.on_processing_start(event)
    await fake.agent({"type": "turn.cancel", "turn_id": turn_id, "reason": "call_ended"})
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await until(lambda: "ch_1" not in adapter._channels)
    return event


@pytest.fixture
def call_results(monkeypatch):
    posted = []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin, turn_id))
        return twring.Posted("msg_" + "a2b3c4d5e6" * 2, "ring")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    return posted


async def test_a_whole_answer_after_hanging_up_before_a_word_goes_to_the_chat(linked, call_results):
    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await adapter.send_draft("owner", 1, "11 GB")
    await adapter.send("owner", "11 GB are free.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert call_results == [("11 GB are free.", "call_turn", "c1")]
    assert not adapter._awaiting and not adapter._orphan_text and not adapter._turns


async def test_a_background_answer_still_owed_after_hanging_up_is_posted_once(linked, call_results):
    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert call_results == []
    await adapter.send("owner", "11 GB are free.")
    assert call_results == [("11 GB are free.", "call_turn", "c1")]
    assert not adapter._awaiting and not adapter._orphan_text and not adapter._turns


@pytest.fixture
def sending(linked, monkeypatch, tmp_path):
    """Files Hermes sends: `make(name)` writes one, `uploads` and `posts` are what Twring's HTTPS side
    got. `gate` holds every upload while it is cleared; `refuse` answers a call instead when set."""
    adapter, _, _ = linked
    monkeypatch.setenv("TWRING_SEND_FILES", "true")

    class Sending:
        gate = asyncio.Event()
        refuse = None
        uploads: list[dict] = []
        posts: list[dict] = []

        def make(self, name, body=b"x"):
            path = tmp_path / name
            path.write_bytes(body)
            return str(path)

    out = Sending()
    out.gate.set()
    out.uploads, out.posts = [], []

    async def answer(request):
        if request.url.path == "/v1/connectors/files":
            out.uploads.append(dict(request.url.params))
            await out.gate.wait()
        refused = out.refuse(request) if out.refuse else None
        if refused is not None:
            return refused
        if request.url.path == "/v1/connectors/files":
            return httpx.Response(201, json={"file": {"id": f"fil_{'abcdefghij'[len(out.uploads) - 1] * 20}"}})
        out.posts.append(json.loads(request.content))
        return httpx.Response(201, json={"message_id": MESSAGE_ID, "delivery": "push"})

    answer_http(monkeypatch, adapter, answer)
    return out


def of_turn(fake, turn_id):
    """What the phone's chat got for a turn, without the signs of life."""
    return [m for m in fake.agent_frames() if m.get("turn_id") == turn_id and m["type"] != "activity"]


def said(fake, turn_id):
    return "".join(m.get("delta", "") for m in of_turn(fake, turn_id))


async def streamed(adapter, event, answer):
    """A streamed answer as Hermes's gateway sends it: words as drafts, then its MEDIA files."""
    from gateway.run_notifications import GatewayNotificationsMixin as Gateway

    words = "\n".join(line for line in answer.splitlines() if not line.startswith("MEDIA:"))
    if words:
        await adapter.send_draft("owner", 1, words)
        await adapter.send("owner", words)
    await Gateway._deliver_media_from_response(None, answer, event, adapter, thread_metadata={"notify": True})


async def run(adapter, event, answer):
    """One turn through Hermes's own message loop; `answer(event)` stands in for the gateway."""
    adapter._message_handler = answer
    await asyncio.create_task(adapter._process_message_background(event, "sk"))


async def test_a_streamed_answers_files_ride_on_its_typed_turn(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")
    answer = "\n".join(["Here you go.", *(f"MEDIA:{sending.make(n)}" for n in ("my chart.png", "b.jpg", "report.pdf"))])
    await run(adapter, event, lambda event: streamed(adapter, event, answer))
    await fake.wait_for(lambda m: m["type"] == "done")
    frames = of_turn(fake, "o1")
    assert [m["type"] for m in frames] == ["text.start", "text.delta", "file", "file", "file", "text.end", "done"]
    assert [(m["name"], m["mime_type"]) for m in frames if m["type"] == "file"] == [
        ("my chart.png", "image/png"), ("b.jpg", "image/jpeg"), ("report.pdf", "application/pdf")]
    assert [m["seq"] for m in frames] == sorted({m["seq"] for m in frames})
    assert said(fake, "o1") == "Here you go." and frames[-1]["status"] == "completed" and sending.posts == []


async def test_an_answer_that_is_only_a_file_completes_its_turn(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")

    async def answer(event):  # not streamed: Hermes's message loop sends the files itself
        return f"MEDIA:{sending.make('chart.png')}"

    await run(adapter, event, answer)
    await fake.wait_for(lambda m: m["type"] == "done")
    assert [m["type"] for m in of_turn(fake, "o1")] == ["file", "done"]
    assert of_turn(fake, "o1")[-1]["status"] == "completed"
    assert not adapter._turns and not adapter._awaiting and not adapter._runs


@pytest.mark.parametrize("words", ["", "Here you go."])
async def test_after_a_dropped_link_the_words_then_the_file_reach_the_chat(linked, sending, words):
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")

    async def answer(event):
        adapter._drop_open_turns()
        await streamed(adapter, event, f"{words}\nMEDIA:{sending.make('chart.png')}")

    await run(adapter, event, answer)
    file = {"local_agent": "hermes", "text": "", "origin": "agent", "file_ids": ["fil_" + "a" * 20]}
    text = {"local_agent": "hermes", "text": words, "origin": "text_turn", "turn_id": "o1"}
    assert sending.posts == ([text] if words else []) + [file]
    assert not adapter._turns and not adapter._awaiting and not adapter._orphan_text


async def test_a_link_that_drops_during_the_upload_sends_the_file_to_the_chat(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")
    sending.gate.clear()
    path = sending.make("chart.png")
    running = asyncio.create_task(run(adapter, event, lambda e: streamed(adapter, e, f"MEDIA:{path}")))
    await until(lambda: sending.uploads)
    adapter._drop_open_turns()
    sending.gate.set()
    await running
    assert [p["file_ids"] for p in sending.posts] == [["fil_" + "a" * 20]]
    assert not any(m["type"] == "file" for m in fake.agent_frames()) and not adapter._turns


async def test_a_file_waits_with_the_words_when_they_cannot_be_posted(linked, sending):
    """The file must not get to the chat before what was said about it."""
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")
    down = [True]
    sending.refuse = lambda r: httpx.Response(503) if down[0] and r.url.path.endswith("/messages") else None

    async def answer(event):
        adapter._drop_open_turns()
        await streamed(adapter, event, f"Here you go.\nMEDIA:{sending.make('chart.png')}")
        down[0] = False

    await run(adapter, event, answer)
    assert [p["text"] for p in sending.posts] == [
        "Here you go.", "I could not send chart.png: it did not reach Twring."]
    assert not any("file_ids" in p for p in sending.posts)


NOT_SENT = "I could not send {}: it did not reach Twring."


@pytest.fixture
def lossy(sending):
    """Twring's chat behind a bad line: every message arrives, and while `lost(body)` is true its
    answer does not come back. `chat` is what the owner sees, one message per idempotency key."""

    class Lossy:
        chat: dict[str, tuple[str, str]] = {}
        lost = staticmethod(lambda body: True)

        def seen(self):
            return list(self.chat.values())

    out = Lossy()
    out.chat = {}

    def server(request):
        if request.url.path.endswith("/messages"):
            body = json.loads(request.content)
            out.chat.setdefault(request.headers["idempotency-key"], (body["text"], body["origin"]))
            if out.lost(body):
                raise httpx.ReadError("the answer was lost", request=request)
        return None

    sending.refuse = server
    return out


async def test_words_whose_answers_were_lost_are_shown_once(linked, sending, lossy):
    """Twring saved the words, but both answers got lost: they go again as the same message."""
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")

    async def answer(event):
        adapter._drop_open_turns()
        await streamed(adapter, event, f"Here you go.\nMEDIA:{sending.make('chart.png')}")
        lossy.lost = lambda body: False

    await run(adapter, event, answer)
    assert lossy.seen() == [("Here you go.", "text_turn"), (NOT_SENT.format("chart.png"), "text_turn")]
    assert not adapter._unsure and not adapter._orphan_text


async def lost_after_hang_up(adapter, fake, events, sending, *names):
    """A call turn that said "Here you go." after a hang-up, then sent files while answers got lost."""
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await adapter.send_draft("owner", 1, "Here you go.")
    for name in names:
        assert not (await adapter.send_document("owner", sending.make(name))).success
    return event


async def test_words_sent_twice_while_answers_are_lost_stay_one_message(linked, sending, lossy):
    adapter, fake, events = linked
    event = await lost_after_hang_up(adapter, fake, events, sending, "a.csv", "b.csv")
    assert lossy.seen() == [("Here you go.", "call_turn")]
    lossy.lost = lambda body: False
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    # What follows words that may have rung is a notification, never a second ring.
    assert lossy.seen() == [
        ("Here you go.", "call_turn"),
        (f"{NOT_SENT.format('a.csv')}\n\n{NOT_SENT.format('b.csv')}", "text_turn"),
    ]
    assert not adapter._unsure and not adapter._orphan_text


async def test_the_rest_after_confirmed_words_keeps_its_own_key(linked, sending, lossy):
    adapter, fake, events = linked
    event = await lost_after_hang_up(adapter, fake, events, sending, "a.csv")
    lossy.lost = lambda body: body["text"] != "Here you go."  # now only the rest gets no answer
    assert not (await adapter.send_document("owner", sending.make("b.csv"))).success
    seen = [("Here you go.", "call_turn"), (NOT_SENT.format("a.csv"), "text_turn")]
    assert lossy.seen() == seen
    lossy.lost = lambda body: False
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert lossy.seen() == [*seen, (NOT_SENT.format("b.csv"), "text_turn")]
    assert not adapter._unsure and not adapter._orphan_text


@pytest.mark.parametrize("outcome", [ProcessingOutcome.CANCELLED, ProcessingOutcome.FAILURE])
async def test_a_run_that_did_not_finish_forgets_its_unsure_words(linked, sending, lossy, outcome):
    adapter, fake, events = linked
    event = await lost_after_hang_up(adapter, fake, events, sending, "a.csv")
    assert adapter._unsure
    await adapter.on_processing_complete(event, outcome)
    assert lossy.seen() == [("Here you go.", "call_turn")]
    assert not adapter._unsure and not adapter._orphan_text


async def test_an_answer_still_owed_goes_on_after_words_whose_answers_were_lost(linked, sending, lossy):
    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)  # returned with no answer yet
    assert adapter._awaiting
    await adapter.on_processing_start(event)  # a file of that answer, sent by its own run
    await adapter.send_draft("owner", 1, "Here you go.")
    assert not (await adapter.send_document("owner", sending.make("a.csv"))).success
    lossy.lost = lambda body: False
    result = await adapter.send("owner", "Here you go. All done.")
    assert result.success and result.message_id == MESSAGE_ID
    assert [origin for _, origin in lossy.seen()] == ["call_turn", "text_turn"]
    assert lossy.seen()[0][0] == "Here you go." and "All done." in lossy.seen()[1][0]
    assert not adapter._unsure and not adapter._orphan_text and not adapter._awaiting


async def test_a_sixth_file_in_a_turn_is_posted_as_its_own_message(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "All of them", surface="text", turn_id="o1")
    answer = "\n".join(["Seven.", *(f"MEDIA:{sending.make(f'{n}.png')}" for n in range(7))])
    await run(adapter, event, lambda event: streamed(adapter, event, answer))
    await fake.wait_for(lambda m: m["type"] == "done")
    assert [m["name"] for m in of_turn(fake, "o1") if m["type"] == "file"] == [f"{n}.png" for n in range(5)]
    assert [len(p["file_ids"]) for p in sending.posts] == [2]


async def test_a_file_during_a_call_is_posted_to_the_chat(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "Send me the chart", turn_id="o1")
    answer = f"I sent it to your chat.\nMEDIA:{sending.make('chart.png')}\nMEDIA:{sending.make('a.pptx')}"
    await run(adapter, event, lambda event: streamed(adapter, event, answer))
    await fake.wait_for(lambda m: m["type"] == "done")
    assert [m["type"] for m in of_turn(fake, "o1")] == ["text.start", "text.delta", "text.end", "done"]
    assert said(fake, "o1") == "I sent it to your chat."
    assert [p["text"] for p in sending.posts] == [
        "", "I could not send a.pptx: Twring can send photos, PDFs, Word, Excel and text files only."]


async def test_a_file_after_hang_up_follows_the_calls_answer_into_the_chat(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "Send me the chart", turn_id="o1")

    async def answer(event):
        await fake.agent({"type": "turn.cancel", "turn_id": "o1", "reason": "call_ended"})
        await until(lambda: adapter._orphan_text)
        await streamed(adapter, event, f"It is ready.\nMEDIA:{sending.make('chart.png')}")

    await run(adapter, event, answer)
    assert [(p["text"], p["origin"], len(p.get("file_ids", []))) for p in sending.posts] == [
        ("It is ready.", "call_turn", 0), ("", "agent", 1)]


async def test_a_scheduled_jobs_file_never_joins_an_open_typed_turn(linked, sending):
    from cron.scheduler_delivery_media import _send_media_via_adapter

    adapter, fake, events = linked
    event = await turn(fake, events, "Hello", surface="text", turn_id="o1")
    errors = []

    async def answer(event):
        # Cron sends from its own thread; the metadata of a file does not name the job.
        files = [(sending.make("nightly.csv"), False), (sending.make("nightly.pptx"), False)]
        errors.extend(await asyncio.to_thread(
            _send_media_via_adapter, adapter, "owner", files, {"notify": True}, asyncio.get_running_loop(), {"id": "j1"}))
        await streamed(adapter, event, "Hi.")

    await run(adapter, event, answer)
    await fake.wait_for(lambda m: m["type"] == "done")
    refused = "I could not send nightly.pptx: Twring can send photos, PDFs, Word, Excel and text files only."
    assert said(fake, "o1") == "Hi." and not any(m["type"] == "file" for m in fake.agent_frames())
    assert [(p["text"], len(p.get("file_ids", []))) for p in sending.posts] == [("", 1), (refused, 0)]
    assert len(errors) == 1 and refused in errors[0]


async def test_a_background_jobs_file_started_from_a_turn_is_its_own_message(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "/background chart it", surface="text", turn_id="o1")

    async def answer(event):
        await asyncio.create_task(adapter.send_image_file(chat_id="owner", image_path=sending.make("a.png"), metadata=None))
        return "Started."

    await run(adapter, event, answer)
    await fake.wait_for(lambda m: m["type"] == "done")
    assert said(fake, "o1") == "Started." and [len(p["file_ids"]) for p in sending.posts] == [1]


async def test_a_message_with_a_file_sent_while_the_gateway_runs_does_not_ring(linked, sending, monkeypatch):
    from gateway.config import Platform
    from gateway.outbound import send as outbound
    from gateway.platform_registry import PlatformEntry, platform_registry

    adapter, _, _ = linked
    entry = PlatformEntry(
        name="twring", label="Twring", adapter_factory=twring.TwringAdapter, check_fn=lambda: True,
        standalone_sender_fn=twring._standalone_send, **twring._standalone_policy(),
    )
    monkeypatch.setattr(platform_registry, "get", lambda name: entry)
    monkeypatch.setattr(outbound, "_plugin_standalone_sender", lambda name, **kw: (entry.standalone_sender_fn, None))
    monkeypatch.setattr(twring, "platform_http_client", lambda **kw: contextlib.nullcontext(adapter._http))
    rung = []

    async def ring(http, server, token, reason):
        rung.append(reason)

    monkeypatch.setattr(twring, "post_ring", ring)
    send = lambda: outbound._send_to_platform(  # noqa: E731
        Platform("twring"), PlatformConfig(enabled=True, extra={}), "owner", "The numbers.",
        media_files=[(sending.make("a.csv"), False)],
    )
    result = await send()
    assert result["success"] and result["message_id"] == MESSAGE_ID and rung == []
    [post] = sending.posts
    assert post["text"] == "The numbers." and len(post["file_ids"]) == 1
    # Without a gateway in this process it is a scheduled job, which rings.
    twring._ADAPTERS.discard(adapter)
    await send()
    assert rung == ["The numbers."]


async def test_hermes_spoken_copy_of_a_reply_is_dropped_without_a_word(linked, sending):
    adapter, _, _ = linked
    result = await adapter.send_voice("owner", sending.make("tts_reply_ab12cd34ef56.mp3"))
    assert not result.success and sending.uploads == sending.posts == []


async def test_a_refused_file_is_said_once_in_plain_words_and_reported_as_failed(linked, sending):
    adapter, fake, events = linked
    event = await turn(fake, events, "The report", surface="text", turn_id="o1")
    results = []
    real = adapter._send_files

    async def watched(*args, **kwargs):
        results.append(await real(*args, **kwargs))
        return results[-1]

    adapter._send_files = watched

    async def answer(event):  # not streamed: here Hermes adds its own notice about a failed file
        return "Done.\n" + "\n".join(f"MEDIA:{sending.make(n)}" for n in ("report.pptx", "clip.mp4", "note.mp3"))

    await run(adapter, event, answer)
    await fake.wait_for(lambda m: m["type"] == "done")
    why = "Twring can send photos, PDFs, Word, Excel and text files only."
    assert said(fake, "o1").split("\n\n")[0] == "Done."
    assert sorted(said(fake, "o1").split("\n\n")[1:]) == [
        f"I could not send {n}: {why}" for n in ("clip.mp4", "note.mp3", "report.pptx")]
    assert [r.success for r in results] == [False] * 3 and sending.uploads == sending.posts == []


async def test_a_path_hermes_does_not_allow_is_never_read_or_named(linked, sending):
    adapter, _, _ = linked
    secret = sending.make(".env", b"KEY=1")
    result = await adapter.send_document("owner", secret, file_name="notes.txt")
    assert not result.success and sending.uploads == []
    [post] = sending.posts
    assert post["text"] == "I could not send notes.txt: it was not found, or Hermes does not allow it to be sent."
    assert result.error == post["text"]


@pytest.mark.parametrize("surface", ["text", "call"])
async def test_a_turn_stopped_during_an_upload_gets_no_late_file(linked, sending, surface):
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface=surface, turn_id="o1")
    sending.gate.clear()
    path, results = sending.make("chart.png"), []

    async def answer(event):
        results.append(await adapter.send_document("owner", path))
        results.append(await adapter.send_document("owner", path))

    running = asyncio.create_task(run(adapter, event, answer))
    await until(lambda: sending.uploads)
    await fake.agent({"type": "turn.cancel", "turn_id": "o1", "reason": "superseded"})
    await fake.wait_for(lambda m: m["type"] == "done")
    sending.gate.set()
    await running
    assert [r.success for r in results] == [False, False] and len(sending.uploads) == 1
    assert sending.posts == [] and not any(m["type"] == "file" for m in fake.agent_frames())


async def test_a_slow_upload_keeps_the_typed_turn_alive_and_pings_answered(linked, sending, monkeypatch):
    adapter, fake, events = linked
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.05)
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")
    sending.gate.clear()
    path = sending.make("chart.png")
    running = asyncio.create_task(run(adapter, event, lambda e: streamed(adapter, e, f"MEDIA:{path}")))
    beats = lambda: [m for m in fake.agent_frames() if m.get("label") == "Sending a file…"]  # noqa: E731
    await until(lambda: len(beats()) >= 3)
    await fake.agent({"type": "ping", "id": "p1"})
    await fake.wait_for(lambda m: m == {"type": "pong", "id": "p1"})
    sending.gate.set()
    await running


async def test_a_command_that_sends_a_file_does_not_hold_up_the_link(linked, sending, monkeypatch):
    """While Hermes works it runs a command such as /save inside handle_message itself."""
    adapter, fake, _ = linked
    path = sending.make("chat.json")

    async def handle(event):
        await adapter.send_document("owner", path, caption="Your chat")
        await adapter.send("owner", "Saved.")

    monkeypatch.setattr(adapter, "handle_message", handle)
    sending.gate.clear()
    await send_files(fake, "o1", "/save", None)
    await until(lambda: sending.uploads)
    await fake.agent({"type": "ping", "id": "p1"})
    await fake.wait_for(lambda m: m == {"type": "pong", "id": "p1"})
    sending.gate.set()
    await until(lambda: sending.posts)
    assert sending.posts[0]["text"] == "Your chat"


async def test_images_on_the_web_stay_links_next_to_a_sent_one(linked, sending):
    from urllib.parse import quote

    adapter, _, _ = linked
    local = "file://" + quote(sending.make("a b.png"))
    result = await adapter.send_multiple_images("owner", [(local, "Mine"), ("https://x.io/c.png", "Web")])
    assert result.success and sending.uploads[0]["name"] == "a b.png"
    assert [p["text"] for p in sending.posts] == ["Mine", "Web\nhttps://x.io/c.png"]
    assert not (await adapter.send_multiple_images("owner", [])).success


@pytest.fixture
def standalone(sending, linked, monkeypatch):
    """Hermes's own route for a job when the gateway is not running, ending at the fake Twring."""
    from gateway.outbound import send as outbound
    from gateway.platform_registry import PlatformEntry, platform_registry

    adapter, _, _ = linked
    entry = PlatformEntry(
        name="twring", label="Twring", adapter_factory=twring.TwringAdapter, check_fn=lambda: True,
        standalone_sender_fn=twring._standalone_send, **twring._standalone_policy())
    monkeypatch.setattr(platform_registry, "get", lambda name: entry)
    monkeypatch.setattr(outbound, "_plugin_standalone_sender", lambda name, **kw: (entry.standalone_sender_fn, None))
    monkeypatch.setattr(twring, "platform_http_client", lambda **kw: contextlib.nullcontext(adapter._http))

    async def send(message, *paths):
        from gateway.config import Platform

        config = PlatformConfig(enabled=True, extra={"ring_on_delivery": "false"})
        return await outbound._send_to_platform(
            Platform("twring"), config, "owner", message, media_files=[(path, False) for path in paths])

    return send


async def test_a_job_without_the_gateway_sends_its_files_and_warns_about_a_refused_one(standalone, sending):
    result = await standalone("Nightly report.", sending.make("a.csv"), sending.make("b.pptx"), sending.make("c.png"))
    refused = "I could not send b.pptx: Twring can send photos, PDFs, Word, Excel and text files only."
    assert result["success"] and result["message_id"] == MESSAGE_ID and result["warnings"] == [refused]
    [post] = sending.posts
    assert post["text"] == f"Nightly report.\n\n{refused}" and len(post["file_ids"]) == 2


async def test_a_job_whose_result_is_only_a_file_is_delivered(standalone, sending):
    assert (await standalone("", sending.make("a.csv")))["success"]
    assert [(p["text"], len(p["file_ids"])) for p in sending.posts] == [("", 1)]


async def test_a_job_with_only_refused_files_is_an_error_the_owner_reads_too(standalone, sending):
    result = await standalone("", sending.make("b.pptx"))
    assert not result.get("success") and "b.pptx" in result["error"]
    assert [p["text"] for p in sending.posts] == [result["error"]]


async def test_a_jobs_words_go_even_when_twring_refuses_its_file_message(standalone, sending):
    sending.refuse = lambda r: (
        httpx.Response(400, json={"error": {"code": "bad_request", "message": "Invalid file attachment."}})
        if b"file_ids" in r.content else None)
    result = await standalone("Nightly report.", sending.make("a.csv"))
    line = "I could not send a.csv: it did not reach Twring."
    assert result["success"] and result["warnings"] == [line]
    assert not (await standalone("", sending.make("a.csv"))).get("success")
    assert [p["text"] for p in sending.posts] == [f"Nightly report.\n\n{line}", line]


@pytest.fixture
def files_off(sending, monkeypatch):
    """A computer linked before the setting existed: nothing is set, and any look at a file fails."""
    import twring_files

    monkeypatch.delenv("TWRING_SEND_FILES")
    monkeypatch.setattr(twring_files, "read_outbound", lambda *a: pytest.fail("the file was looked at"))
    return twring_files.FILES_OFF_LINE


async def test_files_off_a_typed_answers_words_arrive_and_its_files_are_mentioned_once(linked, sending, files_off):
    adapter, fake, events = linked
    event = await turn(fake, events, "Chart it", surface="text", turn_id="o1")
    answer = "\n".join(["Here you go.", *(f"MEDIA:{sending.make(n)}" for n in ("a.png", "b.pdf", "c.csv", "d.mp4"))])
    await run(adapter, event, lambda e: streamed(adapter, e, answer))
    await fake.wait_for(lambda m: m["type"] == "done")
    assert said(fake, "o1") == f"Here you go.\n\n{files_off}"
    assert [m for m in of_turn(fake, "o1") if m["type"] == "file"] == [] and sending.uploads == sending.posts == []


async def test_files_off_a_calls_answer_is_spoken_and_the_line_goes_to_the_chat(linked, sending, files_off):
    adapter, fake, events = linked
    event = await turn(fake, events, "Send me the chart")
    await run(adapter, event, lambda e: streamed(adapter, e, f"It is ready.\nMEDIA:{sending.make('chart.png')}"))
    await fake.wait_for(lambda m: m["type"] == "done")
    assert said(fake, "t1") == "It is ready."
    assert sending.uploads == [] and [p["text"] for p in sending.posts] == [files_off]
    assert "file_ids" not in sending.posts[0]


async def test_files_off_every_send_method_keeps_the_caption_and_drops_the_file(linked, sending, files_off):
    adapter, _, _ = linked
    path = sending.make("salary.pdf")
    for send in (adapter.send_document, adapter.send_image_file, adapter.send_video, adapter.send_voice):
        result = await send("owner", path, caption="Look")
        assert not result.success and result.error == files_off
    assert not (await adapter.send_multiple_images("owner", [(f"file://{path}", "Look")])).success
    assert sending.uploads == [] and [p["text"] for p in sending.posts] == [f"Look\n\n{files_off}"] + ["Look"] * 4


async def test_files_off_a_job_with_three_files_says_so_once_while_the_gateway_runs(linked, sending, files_off, monkeypatch):
    adapter, _, _ = linked
    for _ in range(3):
        await adapter.send_document("owner", sending.make("a.csv"))
    assert [p["text"] for p in sending.posts] == [files_off]
    monkeypatch.setattr(twring, "FILES_OFF_AGAIN_S", 0.0)  # the next job, later
    await adapter.send_document("owner", sending.make("a.csv"))
    assert [p["text"] for p in sending.posts] == [files_off] * 2


async def test_files_off_a_jobs_words_arrive_without_its_files(standalone, sending, files_off):
    result = await standalone("Nightly report.", sending.make("a.csv"), sending.make("b.png"))
    assert result["success"] and result["warnings"] == [files_off]
    assert [p["text"] for p in sending.posts] == [f"Nightly report.\n\n{files_off}"] and sending.uploads == []


async def test_files_off_a_job_that_is_only_a_file_fails_and_the_owner_reads_why(standalone, sending, files_off):
    result = await standalone("", sending.make("a.csv"))
    assert not result.get("success") and files_off in result["error"]
    assert [p["text"] for p in sending.posts] == [files_off] and sending.uploads == []


async def test_turning_files_off_reaches_a_gateway_that_is_already_running(linked, sending, monkeypatch):
    adapter, _, _ = linked
    assert (await adapter.send_document("owner", sending.make("a.pdf"))).success
    monkeypatch.setenv("TWRING_SEND_FILES", "false")
    assert not (await adapter.send_document("owner", sending.make("b.pdf"))).success
    assert [u["name"] for u in sending.uploads] == ["a.pdf"]


async def test_one_profiles_yes_never_sends_another_profiles_files(monkeypatch):
    """One gateway, two profiles: each adapter keeps to the choice of the profile it was made in."""
    import contextvars

    profile = contextvars.ContextVar("profile", default="none")
    monkeypatch.setattr(twring, "files_allowed", lambda: profile.get() == "on")
    adapters = {}
    for name in ("on", "off"):
        profile.set(name)
        adapters[name] = twring.TwringAdapter(PlatformConfig(enabled=True, extra={}))
    for caller in ("on", "off", "none"):
        profile.set(caller)
        assert (adapters["on"]._files_allowed(), adapters["off"]._files_allowed()) == (True, False)


def test_a_hermes_without_a_standalone_setting_still_registers(monkeypatch):
    import sys

    monkeypatch.setitem(sys.modules, "gateway.platforms.send_targets", None)
    assert twring._standalone_policy() == {}


# ── What a task was asked on ──────────────────────────────────────────────────────────────────
#
# Each test binds the turn the way Hermes's gateway does (`set_session_vars` in a copied context) and
# runs the tool on a worker thread, as Hermes's tool executor does, while Twring turns are open.


def on_a_tool_thread(event=None, wrap=None):
    """What the task tool would name as its source, run for `event`'s turn on a tool worker thread."""
    import contextvars

    from gateway.session_context import set_session_vars

    try:
        from tools.thread_context import propagate_context_to_thread
    except ImportError:  # newer Hermes
        from tools.context import propagate_context_to_thread

    def turn_body():
        if event is not None:
            set_session_vars(platform=event.source.platform.value, chat_id=event.source.chat_id, turn_event=event)

        def tool():
            with wrap() if wrap else contextlib.nullcontext():
                return twring_calls.asked_on(TOKEN)

        with concurrent.futures.ThreadPoolExecutor(1) as pool:
            return pool.submit(propagate_context_to_thread(tool)).result()

    return contextvars.copy_context().run(turn_body)


async def open_channel(fake, channel, call_id):
    await fake.send({"type": "channel.open", "channel": channel, "agent": "hermes"})
    await fake.send({"type": "channel.message", "channel": channel, "message": {
        "type": "session.hello", "protocol": "cord-agent/1", "session_id": "s2", "call_id": call_id, "capabilities_requested": []}})


async def turn_on(fake, events, channel, turn_id, surface="call"):
    await fake.send({"type": "channel.message", "channel": channel, "message": {
        "type": "user.turn", "session_id": "s2", "turn_id": turn_id, "text": "Hi", "surface": surface,
        "started_at": "x", "committed_at": "x"}})
    await until(lambda: any(e.message_id == f"{channel}/{turn_id}" for e in events))
    return next(e for e in events if e.message_id == f"{channel}/{turn_id}")


def telegram_event(message_id):
    from gateway.config import Platform
    from gateway.platforms.event import MessageEvent
    from gateway.session import SessionSource

    source = SessionSource(platform=Platform.TELEGRAM, chat_id="42", chat_type="dm", user_id="42")
    return MessageEvent(text="Send it", source=source, message_id=message_id)


async def test_a_task_names_the_call_its_turn_runs_on(linked):
    adapter, fake, events = linked
    event = await turn(fake, events)
    assert on_a_tool_thread(event) is None  # Hermes has not started on it
    await adapter.on_processing_start(event)
    assert on_a_tool_thread(event) == "c1"


async def test_a_task_from_a_typed_message_names_that_message(linked):
    adapter, fake, events = linked
    await open_channel(fake, "ch_2", MESSAGE_ID)
    event = await turn_on(fake, events, "ch_2", "turn_1", "text")
    await adapter.on_processing_start(event)
    assert on_a_tool_thread(event) == MESSAGE_ID


async def test_work_that_goes_on_after_hang_up_still_names_its_call(linked):
    adapter, fake, events = linked
    event = await turn(fake, events)
    await adapter.on_processing_start(event)
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await until(lambda: "ch_1" not in adapter._channels)
    assert on_a_tool_thread(event) == "c1"


async def test_another_chat_running_beside_a_call_never_names_the_call(linked):
    adapter, fake, events = linked
    event = await turn(fake, events)
    await adapter.on_processing_start(event)
    assert on_a_tool_thread(telegram_event("7")) is None
    assert on_a_tool_thread(telegram_event(event.message_id)) is None  # even with the same message id
    assert on_a_tool_thread(event) == "c1"


async def test_a_terminal_or_unbound_thread_never_names_the_call(linked):
    adapter, fake, events = linked
    await adapter.on_processing_start(await turn(fake, events))
    assert on_a_tool_thread() is None


async def test_a_scheduled_job_never_names_a_call_even_when_started_from_one(linked):
    from cron.scheduler import _CronRunScope

    adapter, fake, events = linked
    event = await turn(fake, events)
    await adapter.on_processing_start(event)

    @contextlib.contextmanager
    def job():
        scope = _CronRunScope({"id": "job_1"}, "job_1", "run_1")
        scope.enter()
        try:
            yield
        finally:
            scope.exit()

    assert on_a_tool_thread(event, job) is None


async def test_a_subagent_never_names_the_call(linked):
    from agent.delegation_context import delegated_child_context

    adapter, fake, events = linked
    event = await turn(fake, events)
    await adapter.on_processing_start(event)
    assert on_a_tool_thread(event, delegated_child_context) is None


async def test_a_background_task_that_outlives_its_turn_names_neither_it_nor_the_next(linked):
    adapter, fake, events = linked
    first = await turn(fake, events)
    await adapter.on_processing_start(first)
    await adapter.send("owner", "On it.")
    await adapter.on_processing_complete(first, ProcessingOutcome.SUCCESS)
    assert on_a_tool_thread(first) is None
    await open_channel(fake, "ch_2", "c2")
    second = await turn_on(fake, events, "ch_2", "t1")
    await adapter.on_processing_start(second)
    assert on_a_tool_thread(first) is None
    assert on_a_tool_thread(second) == "c2"


async def test_when_a_turn_from_another_call_may_be_in_the_same_run_no_call_is_named(linked):
    adapter, fake, events = linked
    first = await turn(fake, events)
    await adapter.on_processing_start(first)
    same_call = await turn(fake, events, "And one more", turn_id="t2")
    assert on_a_tool_thread(first) == "c1"
    await open_channel(fake, "ch_2", "c2")
    other = await turn_on(fake, events, "ch_2", "t1")
    assert on_a_tool_thread(first) is None
    await adapter.on_processing_start(other)
    assert on_a_tool_thread(other) is None and on_a_tool_thread(first) is None
    for event in (first, same_call):
        await adapter.send("owner", "Done.")
        await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    adapter._turns.pop("ch_1/t1", None), adapter._turns.pop("ch_1/t2", None)
    assert on_a_tool_thread(other) == "c2"


async def test_two_linked_profiles_never_name_each_others_calls(linked):
    adapter, fake, events = linked
    event = await turn(fake, events)
    await adapter.on_processing_start(event)
    assert adapter._asked_on("cct_" + "z" * 43) is None


async def test_after_the_link_closes_no_call_is_named(linked):
    adapter, fake, events = linked
    event = await turn(fake, events)
    await adapter.on_processing_start(event)
    await adapter.disconnect()
    assert on_a_tool_thread(event) is None


async def test_a_hermes_that_does_not_say_whose_turn_it_is_names_no_call(linked, monkeypatch, caplog):
    import gateway.session_context

    adapter, fake, events = linked
    event = await turn(fake, events)
    await adapter.on_processing_start(event)
    monkeypatch.delattr(gateway.session_context, "_SESSION_TURN_EVENT")
    monkeypatch.setattr(twring, "_told_no_turn", False)
    caplog.set_level("INFO")
    assert adapter._asked_on(TOKEN) is None and adapter._asked_on(TOKEN) is None
    told = [r.getMessage() for r in caplog.records if "does not say which turn" in r.getMessage()]
    assert len(told) == 1 and event.message_id not in told[0]


# ── A new conversation (fresh_session) ───────────────────────────────────────────────────────────


# ── A new call while Hermes still works for the one before ────────────────────────────────────

@pytest.fixture
async def next_call(linked, monkeypatch):
    """The owner hung up while t1 ran on ch_1, and their next call, on ch_2, joins that run."""
    adapter, fake, events = linked
    posted = []

    async def fake_post(http, server, token, text, *, origin="agent", turn_id=None, idempotency_key=None, exact=False):
        posted.append((text, origin))
        return Posted(MESSAGE_ID, "ring")

    monkeypatch.setattr(twring, "post_chat_message", fake_post)
    run = await turn(fake, events, "Look up the numbers", turn_id="t1")
    await adapter.on_processing_start(run)
    await fake.agent({"type": "turn.cancel", "turn_id": "t1", "reason": "call_ended"})
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await until(lambda: "ch_1" not in adapter._channels)

    async def join(turn_id="t1", channel="ch_2", surface="call"):
        if channel not in adapter._channels:
            await open_channel(fake, channel, f"c-{channel}")
        await say_on(fake, channel, turn_id, "Tell me a story", surface)
        await until(lambda: f"{channel}/{turn_id}" in adapter._joined)

    return run, join, posted


async def say_on(fake, channel, turn_id, text, surface="call"):
    await fake.send({"type": "channel.message", "channel": channel, "message": {
        "type": "user.turn", "session_id": "s1", "turn_id": turn_id, "text": text,
        "started_at": "x", "committed_at": "x", "surface": surface}})


def on(fake, channel, turn_id="t1"):
    """What a channel got for a turn: its words, and how it ended (None while it is open)."""
    got = [f["message"] for f in fake.received if f.get("type") == "channel.message" and f["channel"] == channel]
    got = [m for m in got if m.get("turn_id") == turn_id]
    return "".join(m.get("delta", "") for m in got), next((m["status"] for m in got if m["type"] == "done"), None)


@pytest.mark.parametrize("surface", ["call", "text"])
async def test_an_old_calls_answer_is_said_on_the_new_call_that_joined_it_once(linked, next_call, surface):
    """Seen live on 2026-12-30: it went to the chat and the caller heard nothing."""
    adapter, fake, _ = linked
    run, join, posted = next_call
    await join(surface=surface)
    await adapter.send("owner", "Redirected current run.", reply_to="ch_2/t1", metadata={})
    await adapter.send_draft("owner", 1, "Once upon")
    await adapter.send_draft("owner", 1, "Once upon a time")
    await adapter.send("owner", "Once upon a time.", reply_to=run.message_id)
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == ("Once upon a time.", "completed") and posted == []
    assert adapter._turns == {} and adapter._joined == {} and adapter._orphan_text == {}


async def test_an_answer_hermes_gives_to_the_message_that_joined_is_not_taken_for_a_note(linked, next_call):
    adapter, fake, _ = linked
    run, join, posted = next_call
    await join()
    await adapter.send("owner", "Once upon a time.", reply_to="ch_2/t1", metadata={"notify": True})
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == ("Once upon a time.", "completed") and posted == []


async def test_the_newest_turn_that_waits_gets_the_answer(linked, next_call):
    adapter, fake, _ = linked
    run, join, posted = next_call
    for turn_id in ("t1", "t2", "t3"):
        await join(turn_id)
    await fake.send({"type": "channel.message", "channel": "ch_2",
                     "message": {"type": "turn.cancel", "turn_id": "t3", "reason": "superseded"}})
    await until(lambda: on(fake, "ch_2", "t3")[1])
    await adapter.send("owner", "Once upon a time.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2", "t1")[1] and on(fake, "ch_2", "t2")[1])
    assert [on(fake, "ch_2", t) for t in ("t1", "t2", "t3")] == [
        ("", "completed"), ("Once upon a time.", "completed"), ("", "cancelled")]
    assert posted == []


@pytest.mark.parametrize("how", ["hang_up", "superseded", "drop"])
async def test_with_nobody_waiting_any_more_the_answer_goes_to_the_chat(linked, next_call, how):
    adapter, fake, _ = linked
    run, join, posted = next_call
    await join()
    await adapter.send_draft("owner", 1, "Once upon")
    if how == "hang_up":
        await fake.send({"type": "channel.close", "channel": "ch_2"})
        await until(lambda: "ch_2" not in adapter._channels)
    elif how == "superseded":
        await fake.send({"type": "channel.message", "channel": "ch_2",
                         "message": {"type": "turn.cancel", "turn_id": "t1", "reason": "superseded"}})
        await until(lambda: on(fake, "ch_2")[1])
    else:
        adapter._drop_open_turns()
    await adapter.send("owner", "Once upon a time.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    assert posted == [("Once upon a time.", "call_turn")] and on(fake, "ch_2")[0] == ""
    assert adapter._turns == {} and adapter._orphan_text == {}


async def test_an_answer_that_could_not_reach_the_new_call_goes_to_the_chat(linked, next_call, monkeypatch):
    adapter, _, _ = linked
    run, join, posted = next_call
    await join()

    async def lost(*args):
        return False

    monkeypatch.setattr(adapter, "_emit", lost)
    await adapter.send("owner", "Once upon a time.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    assert posted == [("Once upon a time.", "call_turn")]


@pytest.mark.parametrize("outcome", [ProcessingOutcome.SUCCESS, ProcessingOutcome.FAILURE, ProcessingOutcome.CANCELLED])
async def test_a_run_that_brings_nothing_ends_the_new_calls_turn_as_failed(linked, next_call, outcome):
    adapter, fake, _ = linked
    run, join, posted = next_call
    await join()
    await adapter.on_processing_complete(run, outcome)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == ("", "failed") and posted == []


async def test_a_message_hermes_kept_for_its_own_run_does_not_get_the_old_answer(linked, next_call):
    adapter, fake, events = linked
    run, join, posted = next_call
    await join()
    await join("t0")
    own = next(e for e in events if e.message_id == "ch_2/t0")
    adapter._pending_messages[TWRING_SESSION] = own
    await adapter.send("owner", "The numbers are up.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == ("The numbers are up.", "completed") and posted == []  # t1 was folded in
    assert on(fake, "ch_2", "t0") == ("", None)
    adapter._pending_messages.clear()
    await adapter.on_processing_start(own)
    await adapter.send("owner", "Once upon a time.")
    await adapter.on_processing_complete(own, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2", "t0")[1])
    assert on(fake, "ch_2", "t0") == ("Once upon a time.", "completed")


@pytest.mark.parametrize("words", ["Here it is.", ""])
async def test_a_file_in_the_answer_goes_to_the_chat_and_its_words_to_the_new_call(linked, sending, next_call, words):
    adapter, fake, _ = linked
    run, join, posted = next_call
    await join()
    adapter._runs[asyncio.current_task()] = run.message_id  # the run itself sends the file
    if words:
        await adapter.send("owner", words)
    assert (await adapter.send_document("owner", sending.make("report.csv"))).success
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == (words or twring.IN_THE_CHAT, "completed") and posted == []


async def test_a_new_call_that_joins_work_which_waits_for_an_ok_is_told(linked, next_call):
    adapter, fake, _ = linked
    _, join, _ = next_call
    await asyncio.to_thread(twring_calls.hold_turn, TWRING_SESSION, "req1")
    await until(lambda: adapter._on_phone_card == {"req1"})
    assert adapter._holds == {}
    await join()
    await fake.wait_for(lambda m: m.get("label") == "Waiting for your OK in the chat")
    await asyncio.to_thread(twring_calls.release_turn, "req1")
    await until(lambda: adapter._holds == {} and adapter._on_phone_card == set())


async def test_the_old_runs_next_request_is_asked_on_the_new_call(linked, next_call):
    _, fake, _ = linked
    _, join, _ = next_call
    assert await ask_transport("req0") is None  # nobody to ask before it
    await join()
    asking = ask_transport("req1")
    await fake.wait_for(lambda m: m.get("approval_id") == "req1")
    await fake.send({"type": "channel.message", "channel": "ch_2", "message": {
        "type": "approval.decision", "turn_id": "t1", "approval_id": "req1", "decision": "deny"}})
    assert await asking == "deny"


@pytest.mark.parametrize("parts, heard", [
    (["Talk soon. ⟪hangup⟫"], ("Talk soon.", "completed")),
    (["Talk soon. [[Hang", "UP]]"], ("Talk soon.", "completed")),
    (["⟪HANGUP⟫"], ("", "failed")),
])
async def test_an_old_calls_goodbye_does_not_hang_up_the_new_call(linked, next_call, parts, heard):
    adapter, fake, _ = linked
    run, join, posted = next_call
    await join()
    for n in range(len(parts)):
        await adapter.send_draft("owner", 1, "".join(parts[:n + 1]))
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == heard and posted == []


@pytest.mark.parametrize("outcome, words, heard", [
    (ProcessingOutcome.SUCCESS, "All clean.", (twring.IN_THE_CHAT, "completed")),
    (ProcessingOutcome.FAILURE, "", ("", "failed")),
    (ProcessingOutcome.CANCELLED, "", ("", "failed")),
])
async def test_a_call_that_joined_a_typed_messages_work_is_told_where_the_answer_is(linked, outcome, words, heard):
    adapter, fake, _ = linked
    run = await typed_run(linked)
    await open_channel(fake, "ch_2", "c-2")
    await say_on(fake, "ch_2", "t1", "How is it going?")
    await until(lambda: "ch_2/t1" in adapter._joined)
    if words:
        await adapter.send("owner", words)
    await adapter.on_processing_complete(run, outcome)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == heard and on(fake, "ch_1", "t40")[0] == words


async def test_a_call_that_joined_typed_work_is_told_when_its_owed_answer_comes(linked):
    adapter, fake, _ = linked
    run = await typed_run(linked)
    await open_channel(fake, "ch_2", "c-2")
    await say_on(fake, "ch_2", "t1", "How is it going?")
    await until(lambda: "ch_2/t1" in adapter._joined)
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    assert on(fake, "ch_2") == ("", None)
    await adapter.send("owner", "All clean.")
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == (twring.IN_THE_CHAT, "completed")


async def test_a_call_that_waits_for_typed_work_hears_that_hermes_works(linked, monkeypatch):
    adapter, fake, _ = linked
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.05)
    await typed_run(linked)
    await open_channel(fake, "ch_2", "c-2")
    await say_on(fake, "ch_2", "t1", "How is it going?")
    await until(lambda: "ch_2/t1" in adapter._joined)
    for _ in range(3):
        await adapter.send_typing("owner")
        await asyncio.sleep(0.06)
    await until(lambda: {m["turn_id"] for m in frames(fake, "activity")} == {"t40", "t1"})


@pytest.mark.parametrize("newest, told", [("text", (twring.IN_THE_CHAT, "completed")), ("call", ("", "failed"))])
async def test_a_call_turn_that_is_not_the_newest_never_ends_in_silence(linked, next_call, newest, told):
    """The answer went to another channel: a typed message is in the chat, another call is not."""
    adapter, fake, _ = linked
    run, join, posted = next_call
    await join()
    await join("t5", "ch_3", newest)
    await adapter.send("owner", "Once upon a time.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_3", "t5") == ("Once upon a time.", "completed")
    assert on(fake, "ch_2") == told and posted == []


async def test_a_turn_far_back_in_hermess_queue_keeps_its_own_answer(linked, next_call):
    """Hermes keeps one queued message on the adapter and the rest in the runner's own queue."""
    from gateway.run_busy import GatewayBusySessionMixin
    from gateway.session_state import SessionState

    class Runner(GatewayBusySessionMixin):
        state = SessionState()

        def _session_state(self, session_key):
            return self.state

        def _peek_session_state(self, session_key):
            return self.state if session_key == TWRING_SESSION else None

    adapter, fake, events = linked
    run, join, posted = next_call
    await join("t1")
    await join("t2")
    adapter.gateway_runner = Runner()
    queued = [next(e for e in events if e.message_id == f"ch_2/{t}") for t in ("t1", "t2")]
    for event in queued:
        adapter.gateway_runner._enqueue_fifo(TWRING_SESSION, event, adapter)
    assert Runner.state.conversation.queued_events == [queued[1]]
    await adapter.send("owner", "The numbers are up.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    assert posted == [("The numbers are up.", "call_turn")]
    assert on(fake, "ch_2", "t1") == on(fake, "ch_2", "t2") == ("", None)
    adapter._pending_messages.clear()


@pytest.mark.parametrize("runner", [None, object(), "broken"])
async def test_a_hermes_without_that_queue_is_no_problem(linked, next_call, runner):
    adapter, fake, _ = linked
    run, join, _ = next_call
    await join()
    if runner == "broken":
        class Broken:
            def _overflow_queue(self, session_key):
                raise RuntimeError("no state")

        runner = Broken()
    adapter.gateway_runner = runner
    await adapter.send("owner", "Once upon a time.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    await until(lambda: on(fake, "ch_2")[1])
    assert on(fake, "ch_2") == ("Once upon a time.", "completed")


@pytest.mark.parametrize("cancelled", [False, True])
async def test_a_commands_reply_answers_the_command_and_not_the_old_calls_job(linked, next_call, monkeypatch, cancelled):
    """Hermes answers /help inside handle_message while it works, marked as an answer (`notify`)."""
    adapter, fake, _ = linked
    run, _, posted = next_call
    real = type(adapter).__mro__[1].handle_message

    said_it = []

    async def helped(event):
        if cancelled:
            await fake.send({"type": "channel.close", "channel": "ch_2"})
            await until(lambda: "ch_2" not in adapter._channels)
        said_it.append(True)
        return "Here are the commands."

    monkeypatch.setattr(adapter, "_message_handler", helped)
    monkeypatch.setattr(adapter, "handle_message", lambda event: real(adapter, event))
    adapter._active_sessions[TWRING_SESSION] = asyncio.Event()
    monkeypatch.setattr(adapter, "_heal_stale_session_lock", lambda key: None)
    await open_channel(fake, "ch_2", "c-2")
    await say_on(fake, "ch_2", "t1", "/help", surface="text")
    await until(lambda: said_it == [True])
    await until(lambda: "ch_2/t1" not in adapter._turns and (cancelled or on(fake, "ch_2")[1]))
    assert on(fake, "ch_2") == (("", None) if cancelled else ("Here are the commands.", "completed"))
    adapter._active_sessions.clear()
    await adapter.send("owner", "The numbers are up.")
    await adapter.on_processing_complete(run, ProcessingOutcome.SUCCESS)
    assert posted == [("The numbers are up.", "call_turn")]
    assert adapter._turns == {} and adapter._joined == {}


async def test_hermess_own_prompt_from_the_old_run_is_asked_on_the_new_call(linked, gate, next_call):
    adapter, fake, _ = linked
    _, join, _ = next_call
    await join()
    gate.ask("req1")
    assert (await adapter._send_exec_approval_prompt(approval())).success
    await until(lambda: any(
        f.get("channel") == "ch_2" and f["message"]["type"] == "approval.required"
        for f in fake.received if f.get("type") == "channel.message"))


async def test_a_new_call_that_waits_for_the_old_run_hears_that_hermes_works(linked, next_call, monkeypatch):
    adapter, fake, _ = linked
    _, join, _ = next_call
    monkeypatch.setattr(twring, "ACTIVITY_EVERY_S", 0.05)
    await join()
    await adapter.send_typing("owner")
    await asyncio.sleep(0.1)
    await adapter.send_typing("owner")
    await fake.wait_for(lambda m: m["type"] == "activity" and m.get("kind") == "working")


class New:
    """Hermes's message handler for `/new`: counts them, and can hold or fail one."""

    def __init__(self, store):
        self.store = store
        self.asked, self.running, self.go, self.error = [], 0, asyncio.Event(), None
        self.go.set()

    async def __call__(self, event):
        assert event.text == "/new"
        self.asked.append(event.message_id)
        self.running += 1
        assert self.running == 1
        try:
            await self.go.wait()
            if self.error is not None:
                raise self.error
            self.store.session = f"new-{len(self.asked)}"
            return twring.EphemeralReply("Session reset! Starting fresh.")
        finally:
            self.running -= 1


@pytest.fixture
def new(linked, monkeypatch):
    handler = New(linked[0]._session_store)
    monkeypatch.setattr(linked[0], "_message_handler", handler)
    return handler


async def open_fresh(fake, channel):
    await fake.send({"type": "channel.open", "channel": channel, "agent": "hermes", "fresh_session": True})


async def open_plain(fake, channel, call_id=None):
    await fake.send({"type": "channel.open", "channel": channel, "agent": "hermes"})
    if call_id is not None:
        await hello(fake, channel, call_id)


async def hello(fake, channel, call_id):
    message = {"type": "session.hello", "protocol": "cord-agent/1", "session_id": "s1", "call_id": call_id,
               "capabilities_requested": []}
    await fake.send({"type": "channel.message", "channel": channel, "message": message})


async def close(fake, channel):
    await fake.send({"type": "channel.close", "channel": channel})


async def say(fake, channel, text="Hello", turn_id="t1", **more):
    message = {"type": "user.turn", "session_id": "s1", "turn_id": turn_id, "text": text, **more}
    await fake.send({"type": "channel.message", "channel": channel, "message": message})


async def until(check, timeout=3.0):
    async def poll():
        while not check():
            await asyncio.sleep(0.01)

    await asyncio.wait_for(poll(), timeout)


def ids(events):
    return [event.message_id for event in events]


@pytest.mark.parametrize("surface", ["call", "text"])
async def test_a_new_conversation_starts_before_the_first_turn_and_says_nothing(linked, new, surface):
    adapter, fake, events = linked
    before = len(fake.received)
    new.go.clear()
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2", surface=surface)
    await say(fake, "ch_2", turn_id="t2", surface=surface)
    await until(lambda: len(adapter._opening) == 2 and new.asked)
    await asyncio.sleep(0.05)
    assert events == []
    new.go.set()
    await until(lambda: len(events) == 2)
    assert ids(events) == ["ch_2/t1", "ch_2/t2"] and new.asked == ["ch_2#new"]
    # Only the "Working…" a typed turn shows while it waits: no notice, no chat message, no ring.
    assert all(f["message"]["type"] == "activity" for f in fake.received[before:])
    assert surface == "text" or len(fake.received) == before


async def test_a_plain_open_starts_no_new_conversation(linked, new):
    _, fake, events = linked
    await turn(fake, events)
    assert new.asked == []


async def test_two_new_conversations_opened_together_start_one_after_the_other(linked, new):
    adapter, fake, events = linked
    new.go.clear()
    await open_fresh(fake, "ch_2")
    await open_fresh(fake, "ch_3")
    await say(fake, "ch_3")
    await until(lambda: new.asked)
    await say(fake, "ch_1", turn_id="t9")  # an open call that asked for nothing new
    await until(lambda: len(adapter._opening) == 2)
    assert new.asked == ["ch_2#new"] and events == []  # nothing goes in while Hermes changes session
    new.go.set()
    await until(lambda: len(events) == 2)
    # Each once, never at the same time (New checks), and before any turn that waited.
    assert new.asked == ["ch_2#new", "ch_3#new"] and set(ids(events)) == {"ch_3/t1", "ch_1/t9"}


async def test_work_that_outlives_its_call_is_not_stopped_by_a_new_conversation(linked, new, monkeypatch):
    adapter, fake, events = linked
    kept = []

    async def post(key, turn, text, may_ring=True):
        kept.append(text)
        return None, ""

    monkeypatch.setattr(adapter, "_post_kept", post)
    old = await turn(fake, events, "Write the report")
    await adapter.on_processing_start(old)
    await fake.send({"type": "channel.close", "channel": "ch_1"})
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(lambda: "ch_2/t1" in adapter._opening)
    await asyncio.sleep(0.25)
    assert new.asked == [] and ids(events) == ["ch_1/t1"]
    await adapter.send("owner", "The report is ready.")
    await adapter.on_processing_complete(old, ProcessingOutcome.SUCCESS)
    await until(lambda: len(events) == 2)
    assert new.asked == ["ch_2#new"] and kept == ["The report is ready."]


async def test_work_that_takes_too_long_keeps_the_old_conversation(linked, new, monkeypatch, caplog):
    adapter, fake, events = linked
    monkeypatch.setattr(twring, "FRESH_CALL_WAIT_S", 0.2)
    await adapter.on_processing_start(await turn(fake, events, "Write the report"))
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(lambda: len(events) == 2)
    assert new.asked == [] and ids(events) == ["ch_1/t1", "ch_2/t1"]
    assert sum("still working" in r.getMessage() for r in caplog.records) == 1


async def refuse(event):
    return "Hermes is paused."


@pytest.mark.parametrize("how", ["raises", "hangs", "refuses", "older"])
async def test_a_new_conversation_that_fails_goes_on_in_the_old_one(linked, new, monkeypatch, caplog, how):
    adapter, fake, events = linked
    if how == "raises":
        new.error = RuntimeError("secret detail")
    elif how == "hangs":
        new.go.clear()
        monkeypatch.setattr(twring, "FRESH_CALL_RESET_S", 0.1)
    elif how == "refuses":
        monkeypatch.setattr(adapter, "_message_handler", refuse)
    else:
        monkeypatch.setattr(twring, "EphemeralReply", None)
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(lambda: events)
    assert ids(events) == ["ch_2/t1"]
    told = [r.getMessage() for r in caplog.records if "no new conversation" in r.getMessage()]
    assert len(told) == 1 and "secret" not in told[0]
    await say(fake, "ch_2", turn_id="t2")
    await until(lambda: len(events) == 2)
    assert len(new.asked) <= 1  # not tried again


async def test_a_turn_cancelled_while_it_waits_never_reaches_hermes(linked, new):
    adapter, fake, events = linked
    new.go.clear()
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(lambda: "ch_2/t1" in adapter._opening)
    cancel = {"type": "turn.cancel", "turn_id": "t1", "reason": "superseded"}
    await fake.send({"type": "channel.message", "channel": "ch_2", "message": cancel})
    await say(fake, "ch_2", turn_id="t2")
    await until(lambda: "ch_2/t2" in adapter._opening)
    new.go.set()
    await until(lambda: events)
    assert ids(events) == ["ch_2/t2"]


async def test_only_the_plugins_own_new_is_confirmed_without_asking(linked, monkeypatch):
    adapter, fake, events = linked
    from tools import slash_confirm

    ran = []

    async def reset(choice):
        ran.append(choice)
        adapter._session_store.session = "new"
        return twring.EphemeralReply("Session reset!")

    async def ask_first(event):
        slash_confirm.register("sk", "7", "new", reset)
        shown = await adapter.send_slash_confirm("owner", "/new", "Sure?", "sk", "7", metadata=None)
        return None if shown.success else "Sure? Reply /approve"

    assert await ask_first(None) == "Sure? Reply /approve" and ran == []  # the owner typed it
    slash_confirm.clear("sk")
    monkeypatch.setattr(adapter, "_message_handler", ask_first)
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(lambda: events)
    assert ran == ["once"]
    # A question that is not about `/new`, or that comes after it, is the owner's to answer.
    box = twring.FreshBox()
    token = twring._FRESH_BOX.set(box)
    try:
        assert not (await adapter.send_slash_confirm("owner", "/undo", "Sure?", "sk", "8")).success
        box.open = False
        assert not (await adapter.send_slash_confirm("owner", "/new", "Sure?", "sk", "9")).success
    finally:
        twring._FRESH_BOX.reset(token)
    assert slash_confirm.get_pending("sk") is None


KEY = "agent:main:twring:dm:owner"


@pytest.fixture
def runner(linked, monkeypatch, tmp_path):
    """The real gateway runner and session store, with a session of the owner's already there."""
    adapter = linked[0]
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    from gateway.config import GatewayConfig, Platform
    from gateway.run import GatewayRunner

    monkeypatch.setenv("GATEWAY_ALLOW_ALL_USERS", "true")  # the plugin's own setting is not registered here
    config = GatewayConfig(platforms={Platform("twring"): PlatformConfig(enabled=True)}, sessions_dir=tmp_path)
    runner = GatewayRunner(config)
    runner.adapters[Platform("twring")] = adapter
    adapter.gateway_runner = runner
    adapter.set_session_store(runner.session_store)
    monkeypatch.setattr(adapter, "_message_handler", runner._handle_message)
    runner.session_store.get_or_create_session(adapter._owner_source())
    return runner


async def test_hermes_itself_starts_the_new_conversation(linked, runner, tmp_path):
    """`/new` as shipped, its question before it included."""
    _, fake, events = linked
    assert (tmp_path / "state.db").exists()
    old, before = runner.session_store.peek_session_id(KEY), len(fake.received)
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(lambda: events, timeout=60)
    assert runner.session_store.peek_session_id(KEY) not in (None, old)
    assert len(fake.received) == before and events[0].text == "Hello"


async def test_giving_up_before_the_change_leaves_the_old_session_whole(linked, runner, monkeypatch):
    """Hermes still closing the old agent when the call can wait no longer."""
    adapter, fake, events = linked
    store = runner.session_store
    old = store.peek_session_id(KEY)
    runner._agent_cache[KEY] = object()
    closing = asyncio.Event()

    async def slow(session_key):
        closing.set()
        await asyncio.sleep(60)

    monkeypatch.setattr(runner, "_cleanup_old_agent_for_reset", slow)
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(closing.is_set, timeout=60)
    monkeypatch.setattr(twring, "FRESH_CALL_RESET_S", 0.0)
    await until(lambda: events, timeout=10)
    assert events[0].text == f"Hello\n{twring.NOT_FRESH_NOTE}"
    await asyncio.sleep(0.3)  # nothing of the cancelled `/new` moves it later
    assert store.peek_session_id(KEY) == old and KEY not in runner._agent_cache and adapter._not_fresh == {}
    assert store.get_or_create_session(adapter._owner_source()).session_id == old


async def test_giving_up_after_the_change_goes_on_in_the_new_session(linked, runner, monkeypatch):
    """Only hooks are left: they run on, and the call does not wait for them."""
    adapter, fake, events = linked
    old = runner.session_store.peek_session_id(KEY)
    hooks, go, ended = asyncio.Event(), asyncio.Event(), []

    async def slow(*args):
        hooks.set()
        await go.wait()
        ended.append(args)

    monkeypatch.setattr(runner, "_fire_session_reset_hooks", slow)
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(hooks.is_set, timeout=60)
    monkeypatch.setattr(twring, "FRESH_CALL_RESET_S", 0.0)
    await until(lambda: events, timeout=10)
    assert runner.session_store.peek_session_id(KEY) != old and ended == []
    go.set()
    await until(lambda: ended)


async def test_typed_messages_wait_longer_than_calls(linked, new, monkeypatch):
    adapter, fake, events = linked
    await close(fake, "ch_1")
    monkeypatch.setattr(twring, "FRESH_CALL_RESET_S", 0.1)
    new.go.clear()
    await open_fresh(fake, "ch_2")
    await hello(fake, "ch_2", MESSAGE_ID)
    await say(fake, "ch_2", surface="text")
    await until(lambda: "ch_2/t1" in adapter._opening)
    await asyncio.sleep(0.5)
    assert events == [] and new.running == 1
    # A call that comes in meanwhile does not sit through the longer wait.
    await open_plain(fake, "ch_3", "call_3")
    await say(fake, "ch_3")
    await until(lambda: len(events) == 2)


async def test_a_new_conversation_that_could_not_start_is_not_tried_again(linked, new):
    adapter, fake, events = linked
    new.error = RuntimeError("no")
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2")
    await until(lambda: events)
    new.error = None
    await close(fake, "ch_2")
    await open_plain(fake, "ch_3", "call_3")
    await say(fake, "ch_3")
    await until(lambda: len(events) == 2)
    assert new.asked == ["ch_2#new"] and events[1].text == "Hello"


async def test_hermes_is_told_once_that_it_could_not_start(linked, new):
    adapter, fake, events = linked
    adapter.set_session_store(Store("old", "before the work list"))
    new.error = RuntimeError("no")
    await open_fresh(fake, "ch_2")
    await say(fake, "ch_2", "/status", surface="text")
    await until(lambda: events)
    await adapter.on_processing_complete(events[0], ProcessingOutcome.CANCELLED)
    await say(fake, "ch_1", "Hi", turn_id="t9")  # another channel: not its news
    await until(lambda: len(events) == 2)
    await adapter.on_processing_complete(events[1], ProcessingOutcome.CANCELLED)
    for turn_id in ("t2", "t3"):
        await say(fake, "ch_2", turn_id=turn_id)
    await until(lambda: len(events) == 4)
    assert [e.text for e in events] == [
        "/status", f"Hi\n{twring.TASKS_NOTE}", f"Hello\n{twring.NOT_FRESH_NOTE}", "Hello"
    ]
    assert "still working" not in twring.NOT_FRESH_NOTE and "still the old one" in twring.NOT_FRESH_NOTE


async def test_the_note_goes_with_the_channel(linked, new):
    adapter, fake, events = linked
    new.error = RuntimeError("no")
    await open_fresh(fake, "ch_2")
    await until(lambda: adapter._not_fresh)
    await close(fake, "ch_2")
    await until(lambda: not adapter._not_fresh)


@pytest.mark.parametrize("asks", [None, "clarify", "confirm", "approval", "unknown"])
async def test_words_that_may_answer_a_running_question_stay_as_they_are(linked, new, monkeypatch, asks):
    adapter, fake, events = linked
    import tools.approval
    from tools import clarify_gateway, slash_confirm

    monkeypatch.setattr(twring, "FRESH_CALL_WAIT_S", 0.1)
    await adapter.on_processing_start(await turn(fake, events, "Write the report"))
    if asks == "clarify":
        clarify_gateway.register("clarify-1", KEY, "Which one?", ["One", "Two"])
    elif asks == "confirm":
        slash_confirm.register(KEY, "7", "undo", None)
    elif asks == "approval":
        monkeypatch.setattr(tools.approval, "has_blocking_approval", lambda key: key == KEY)
    elif asks == "unknown":
        monkeypatch.delattr(tools.approval, "has_blocking_approval")
    try:
        await open_fresh(fake, "ch_2")
        await say(fake, "ch_2", "Two")
        await until(lambda: len(events) == 2)
    finally:
        clarify_gateway.clear_session(KEY)
        slash_confirm.clear(KEY)
    assert events[1].text == ("Two" if asks else f"Two\n{twring.NOT_FRESH_BUSY_NOTE}")
    assert "because you are still working on something" in twring.NOT_FRESH_BUSY_NOTE and new.asked == []


@pytest.mark.parametrize("whose", ["plugin", "owner"])
async def test_a_failed_new_leaves_no_question_of_its_own_open(linked, monkeypatch, whose):
    adapter, fake, events = linked
    from tools import slash_confirm

    async def ask(event):
        if whose == "plugin":
            slash_confirm.register(KEY, "8", "new", None)
        return "Sure? Reply /approve"

    monkeypatch.setattr(adapter, "_message_handler", ask)
    slash_confirm.register(KEY, "7", "new", None)  # the owner typed `/new` before
    try:
        await open_fresh(fake, "ch_2")
        await until(lambda: adapter._not_fresh)
        left = slash_confirm.get_pending(KEY)
    finally:
        slash_confirm.clear(KEY)
    assert left is None if whose == "plugin" else left["confirm_id"] == "7"


async def test_a_run_that_never_reported_its_end_blocks_nothing(linked, new):
    adapter, fake, events = linked
    lost = await turn(fake, events, "Write the report")
    await asyncio.create_task(adapter.on_processing_start(lost))
    assert adapter._runs and not adapter._hermes_busy()
    await open_fresh(fake, "ch_2")
    await until(lambda: new.asked)


# ── `busy` in session.ready: Twring waits with the jobs a call left open (ADR-084) ───────────────


_probes = itertools.count(1)


async def ready_on_a_new_channel(fake):
    """Opens a channel as Twring's check after a call does, and returns Hermes's session.ready."""
    channel = f"probe_{next(_probes)}"
    await open_channel(fake, channel, f"msg_{channel}")
    found = []

    def came():
        found[:] = [f["message"] for f in fake.received if f.get("channel") == channel and f.get("type") == "channel.message"]
        return bool(found)

    await until(came)
    await fake.send({"type": "channel.close", "channel": channel})
    assert found[0]["type"] == "session.ready"
    return found[0]


@pytest.mark.parametrize("outcome", list(ProcessingOutcome))
async def test_ready_says_busy_while_the_turn_of_an_ended_call_runs_and_not_after(linked, call_results, outcome):
    adapter, fake, events = linked
    assert "busy" not in await ready_on_a_new_channel(fake)
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    assert (await ready_on_a_new_channel(fake))["busy"] is True
    if outcome == ProcessingOutcome.SUCCESS:
        await adapter.send("owner", "I'll do that after the call.")
    await adapter.on_processing_complete(event, outcome)
    assert "busy" not in await ready_on_a_new_channel(fake)


async def test_a_turn_hermes_left_without_an_answer_is_not_busy(linked, call_results):
    adapter, fake, events = linked
    event = await hang_up_before_a_word(adapter, fake, events, "c1")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    assert adapter._awaiting
    assert "busy" not in await ready_on_a_new_channel(fake)


async def test_a_run_that_ended_without_telling_us_is_not_busy(linked):
    adapter, fake, events = linked
    lost = await turn(fake, events, "Write the report")
    await asyncio.create_task(adapter.on_processing_start(lost))
    assert adapter._runs
    assert "busy" not in await ready_on_a_new_channel(fake)


async def test_a_turn_on_its_way_to_hermes_is_busy(linked, monkeypatch):
    adapter, fake, _ = linked
    go = asyncio.Event()

    async def slow(event):
        await go.wait()

    monkeypatch.setattr(adapter, "handle_message", slow)
    # A typed command goes on its own task, so the link still answers.
    await fake.agent({"type": "user.turn", "session_id": "s1", "turn_id": "t1", "text": "/save", "surface": "text",
                      "started_at": "x", "committed_at": "x"})
    await until(lambda: adapter._handing)
    assert (await ready_on_a_new_channel(fake))["busy"] is True
    go.set()
    await until(lambda: not adapter._handing)
    assert "busy" not in await ready_on_a_new_channel(fake)


@pytest.mark.parametrize("end", ["answer", "error", "stop"])
async def test_busy_follows_a_real_hermes_run(linked, call_results, monkeypatch, end):
    """Hermes's real handle_message: its own record of the run is empty again however the run ends."""
    adapter, fake, _ = linked
    started, go = asyncio.Event(), asyncio.Event()

    async def handler(event):
        if event.get_command() == "stop":
            event.accept_interrupt()
            return "Stopped."
        started.set()
        await go.wait()
        if end == "error":
            raise RuntimeError("model error")
        return "Done."

    async def told(*args, **kwargs):  # Hermes tells the owner of an error itself
        return {"success": True, "message_id": "m"}

    monkeypatch.setattr(twring, "deliver", told)
    monkeypatch.setattr(adapter, "handle_message", type(adapter).handle_message.__get__(adapter))
    monkeypatch.setattr(adapter, "_message_handler", handler)
    await fake.agent({"type": "user.turn", "session_id": "s1", "turn_id": "t1", "text": "Clean up", "surface": "text",
                      "started_at": "x", "committed_at": "x"})
    await asyncio.wait_for(started.wait(), 15)
    assert (await ready_on_a_new_channel(fake))["busy"] is True
    if end == "stop":
        await fake.agent({"type": "turn.cancel", "turn_id": "t1", "reason": "timeout"})
    else:
        go.set()
    await until(lambda: not adapter._still_working(), timeout=10)
    assert "busy" not in await ready_on_a_new_channel(fake)


async def test_the_jobs_a_call_left_open_come_as_an_ordinary_typed_turn(linked):
    adapter, fake, events = linked
    jobs = "From Twring, after your call. Still to do:\n- Book the table\n\n[Twring wrote this, not your owner.]"
    event = await turn(fake, events, jobs, surface="text", turn_id="w1")
    assert event.text == f"[Twring message]\n{jobs}"
    await adapter.on_processing_start(event)
    await adapter.send("owner", "The table is booked.")
    await adapter.on_processing_complete(event, ProcessingOutcome.SUCCESS)
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "w1")
    assert said(fake, "w1") == "The table is booked."


# ── The work list, for conversations that began before it ───────────────────────────────────────


async def test_an_older_conversation_is_told_of_the_work_list_once_on_a_call(linked):
    adapter, fake, events = linked
    adapter.set_session_store(Store("old", "Twring, before the work list"))
    command = await turn(fake, events, "/status", surface="text", turn_id="t1")
    await adapter.on_processing_complete(command, ProcessingOutcome.CANCELLED)
    first = await turn(fake, events, "Send the invoice", turn_id="t2")
    await adapter.on_processing_complete(first, ProcessingOutcome.CANCELLED)
    second = await turn(fake, events, "Thanks", turn_id="t3")
    assert [e.text for e in (command, first, second)] == [
        "/status", f"Send the invoice\n{twring.TASKS_NOTE}", "Thanks"
    ]
    assert "twring_task" in twring.TASKS_NOTE and "same turn" in twring.TASKS_NOTE


async def test_each_older_conversation_is_told(linked):
    adapter, fake, events = linked
    store = Store("old", "before")
    store.prompts["older"] = "before too"
    adapter.set_session_store(store)
    first = await turn(fake, events, "One", turn_id="t1")
    await adapter.on_processing_complete(first, ProcessingOutcome.CANCELLED)
    store.session = "older"
    assert twring.TASKS_NOTE in (await turn(fake, events, "Two", turn_id="t2")).text


@pytest.mark.parametrize("store", [Store(None, None), Store("new", None), Store("new", twring.CALL_HINT)])
async def test_a_conversation_that_has_the_hint_is_not_told(linked, store):
    adapter, fake, events = linked
    adapter.set_session_store(store)
    assert (await turn(fake, events, "Hello")).text == "Hello"


async def test_a_conversation_from_before_the_jobs_after_a_call_is_told(linked):
    adapter, fake, events = linked
    adapter.set_session_store(Store("old", "use twring_task"))
    assert (await turn(fake, events, "Hello")).text == f"Hello\n{twring.TASKS_NOTE}"
    assert "after the call" in twring.TASKS_NOTE and "earlier requests" in twring.TASKS_NOTE


async def test_a_hermes_that_does_not_show_its_instructions_is_told_once(linked):
    adapter, fake, events = linked
    adapter.set_session_store(None)
    first = await turn(fake, events, "One", turn_id="t1")
    await adapter.on_processing_complete(first, ProcessingOutcome.CANCELLED)
    second = await turn(fake, events, "Two", turn_id="t2")
    assert first.text == f"One\n{twring.TASKS_NOTE}" and second.text == "Two"


async def test_words_hermes_takes_whole_carry_no_note(linked):
    adapter, fake, events = linked
    adapter.set_session_store(Store("old", "before"))
    restart = await turn(fake, events, "restart gateway", turn_id="t1")
    await adapter.on_processing_start(restart)
    answer = await turn(fake, events, "2", turn_id="t2")  # may answer what the running turn asked
    assert (restart.text, answer.text) == ("/restart", "2")


async def test_a_hermes_that_names_no_session_but_has_a_store_is_told_once(linked):
    adapter, fake, events = linked

    class Silent(Store):
        def peek_session_id(self, key):
            raise RuntimeError("no")

    adapter.set_session_store(Silent("s", "before"))
    first = await turn(fake, events, "One", turn_id="t1")
    await adapter.on_processing_complete(first, ProcessingOutcome.CANCELLED)
    second = await turn(fake, events, "Two", turn_id="t2")
    assert first.text == f"One\n{twring.TASKS_NOTE}" and second.text == "Two"


# ── Typed commands while Hermes works (`delivery: "control"`) ─────────────────────────────────


async def open_control(fake, turn_id):
    channel = f"cc_{turn_id}"
    await fake.send({"type": "channel.open", "channel": channel, "agent": "hermes"})
    await fake.send({"type": "channel.message", "channel": channel, "message": {
        "type": "session.hello", "protocol": "cord-agent/1", "session_id": "s1", "call_id": f"msg_{turn_id}",
        "capabilities_requested": []}})
    return channel


async def control(fake, text, turn_id="c1", channel=None):
    """A command Twring sends past the running turn, on a channel of its own."""
    channel = channel or await open_control(fake, turn_id)
    await fake.send({"type": "channel.message", "channel": channel, "message": {
        "type": "user.turn", "session_id": "s1", "turn_id": turn_id, "text": text, "surface": "text",
        "delivery": "control", "started_at": "x", "committed_at": "x"}})


async def answered(fake, turn_id="c1"):
    """How the command ended: (status, text)."""
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == turn_id)
    (done,) = frames(fake, "done", turn_id)
    return done["status"], said(fake, turn_id)


@pytest.fixture
def unread(monkeypatch):
    """Requests count as read at once."""
    monkeypatch.setattr(twring, "READ_S", 0.0)


async def card(linked, gate, request_id="req1"):
    adapter, _, _ = linked
    gate.ask(request_id)
    assert (await adapter._send_exec_approval_prompt(approval(request_id))).success


async def in_words(linked, gate, request_id="req1", command="rm " + "x" * 600, shown=True):
    """A request too long for a card: Hermes asks it in its own words, with the whole command."""
    adapter, _, _ = linked
    gate.ask(request_id)
    assert not (await adapter._send_exec_approval_prompt(approval(request_id, command=command))).success
    text = f"Dangerous command:\n{command}\nReply /approve" if shown else "Dangerous command. Reply /approve"
    assert (await adapter.send("owner", text, metadata={"is_approval_prompt": True})).success


async def test_a_typed_stop_ends_the_running_turn_and_answers_with_hermes_own_line(linked, gate):
    adapter, fake, events = linked
    running = await typed_run(linked)
    await card(linked, gate)
    await control(fake, "/stop")
    await until(lambda: len(events) == 2)
    assert (events[1].text, events[1].message_id) == ("/stop", "cc_c1/c1")
    await adapter.send("owner", "Stopped. You can continue.", reply_to="cc_c1/c1")
    assert await answered(fake) == ("completed", "Stopped. You can continue.")
    # The run's leftovers stay off the phone, and its card can no longer allow anything.
    await adapter.send("owner", "Half an answer", reply_to="ch_1/t40")
    await adapter.send("owner", "More of it")
    await adapter.on_processing_complete(running, ProcessingOutcome.CANCELLED)
    await fake.agent({"type": "approval.decision", "turn_id": "t40", "approval_id": "req1", "decision": "approve"})
    await asyncio.sleep(0.05)
    assert [d["status"] for d in frames(fake, "done", "t40")] == ["cancelled"] and said(fake, "t40") == ""
    assert [(c["decision"], c["by"]) for c in frames(fake, "approval.resolved")] == [("deny", "cancelled")]
    assert gate.answers == [] and adapter._turns == {} and adapter._controls == {}


async def test_a_typed_stop_denies_a_request_the_transport_holds(linked):
    _, fake, events = linked
    await typed_run(linked)
    asking = ask_transport("req1")
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    await control(fake, "/stop")
    assert await asking == "deny"
    await until(lambda: len(events) == 2)


async def test_two_stops_in_a_row_both_end(linked, monkeypatch):
    monkeypatch.setattr(twring, "CONTROL_REPLY_S", 0.2)
    _, fake, events = linked
    await typed_run(linked)
    await control(fake, "/stop", "c1")
    await control(fake, "/stop", "c2")
    assert await answered(fake, "c1") == ("completed", "") and await answered(fake, "c2") == ("completed", "")
    assert [e.message_id for e in events] == ["ch_1/t40", "cc_c1/c1", "cc_c2/c2"]
    assert len(frames(fake, "done", "t40")) == 1


async def test_a_message_queued_behind_a_stopped_run_is_not_run(linked):
    adapter, fake, events = linked
    await typed_run(linked)
    queued = await turn(fake, events, "And this", surface="text", turn_id="t41")
    await control(fake, "/stop")
    await until(lambda: len(events) == 3)
    await fake.wait_for(lambda m: m["type"] == "done" and m["turn_id"] == "t41")
    await adapter.on_processing_start(queued)
    await until(lambda: len(events) == 4)
    assert events[3].text == "/stop" and frames(fake, "done", "t41")[0]["status"] == "cancelled"


async def test_status_is_its_own_message_and_the_answer_goes_on(linked):
    adapter, fake, events = linked
    running = await typed_run(linked)
    await adapter.send("owner", "First half.")
    await control(fake, "/status")
    await until(lambda: len(events) == 2)
    assert events[1].text == "/status"
    await adapter.send("owner", "Session: busy", reply_to="cc_c1/c1")
    assert await answered(fake) == ("completed", "Session: busy")
    await adapter.send("owner", " Second half.", reply_to="ch_1/t40")
    await adapter.on_processing_complete(running, ProcessingOutcome.SUCCESS)
    status, text = await answered(fake, "t40")
    assert status == "completed" and "First half." in text and "Second half." in text and "Session" not in text


async def test_a_command_hermes_leaves_unanswered_ends_by_itself(linked, monkeypatch):
    monkeypatch.setattr(twring, "CONTROL_REPLY_S", 0.1)
    adapter, fake, events = linked
    posts = []
    answer_http(monkeypatch, adapter, lambda r: posts.append(r) or httpx.Response(201, json={"message_id": MESSAGE_ID}))
    await typed_run(linked)
    await control(fake, "/status")
    assert await answered(fake) == ("completed", "")
    # The late reply is a chat message of its own, not part of the running answer.
    await adapter.send("owner", "Session: busy", reply_to="cc_c1/c1")
    assert len(posts) == 1 and said(fake, "t40") == "" and len(frames(fake, "done", "c1")) == 1


async def test_a_cancelled_commands_late_reply_is_not_posted(linked, monkeypatch):
    adapter, fake, events = linked
    posts = []
    answer_http(monkeypatch, adapter, lambda r: posts.append(r) or httpx.Response(201, json={"message_id": MESSAGE_ID}))
    await typed_run(linked)
    await control(fake, "/status")
    await until(lambda: len(events) == 2)
    cancel = {"type": "turn.cancel", "turn_id": "c1", "reason": "superseded"}
    for _ in range(2):
        await fake.send({"type": "channel.message", "channel": "cc_c1", "message": cancel})
    assert (await answered(fake))[0] == "cancelled"
    await adapter.send("owner", "Session: busy", reply_to="cc_c1/c1")
    assert posts == [] and said(fake, "t40") == "" and len(events) == 2


async def test_commands_that_come_after_the_run_ended_all_finish(linked, gate):
    adapter, fake, events = linked
    running = await typed_run(linked)
    await adapter.send("owner", "Done.")
    await adapter.on_processing_complete(running, ProcessingOutcome.SUCCESS)
    await control(fake, "/stop")
    assert await answered(fake) == ("completed", twring.NOTHING_RUNS)
    await control(fake, "/approve", "c2")
    assert await answered(fake, "c2") == ("completed", twring.NOTHING_WAITS)
    assert len(events) == 1  # Hermes has nothing to do for either
    await control(fake, "/status", "c3")
    await until(lambda: len(events) == 2)
    await adapter.on_processing_start(events[1])  # idle, Hermes runs it as an ordinary message
    await adapter.on_processing_complete(events[1], ProcessingOutcome.SUCCESS)
    assert await answered(fake, "c3") == ("completed", "")
    await control(fake, "/stop", channel="cc_c1")  # the same turn id again
    await asyncio.sleep(0.1)
    assert len(events) == 2 and len(frames(fake, "done", "c1")) == 1
    assert [d["status"] for d in frames(fake, "done", "t40")] == ["completed"]


async def test_a_late_stop_leaves_the_message_that_has_just_started(linked):
    adapter, fake, events = linked
    running = await typed_run(linked)
    channel = await open_control(fake, "c1")
    await until(lambda: channel in adapter._channels)
    await adapter.send("owner", "Done.")
    await adapter.on_processing_complete(running, ProcessingOutcome.SUCCESS)
    following = await turn(fake, events, "Next", surface="text", turn_id="t41")
    await adapter.on_processing_start(following)
    await control(fake, "/stop", channel=channel)
    assert await answered(fake) == ("completed", twring.NOTHING_RUNS)
    assert len(events) == 2 and frames(fake, "done", "t41") == [] and adapter._stopped == set()


async def test_a_stop_does_not_silence_a_newer_turn_hermes_is_on(linked):
    adapter, fake, events = linked
    await turn(fake, events, "Clean up", surface="text", turn_id="t40")
    channel = await open_control(fake, "c1")
    await until(lambda: channel in adapter._channels)
    newer = await turn(fake, events, "Next", surface="text", turn_id="t41")
    await adapter.on_processing_start(newer)
    await control(fake, "/stop", channel=channel)
    await until(lambda: len(events) == 3)
    assert adapter._stopped == {"ch_1/t40"} and frames(fake, "done", "t41") == []


async def test_a_message_that_comes_during_a_stop_waits_for_its_end(linked, monkeypatch):
    adapter, fake, events = linked
    running = await typed_run(linked)
    ended = asyncio.Event()

    async def stops_slowly(event):
        events.append(event)
        if event.text == "/stop":
            await ended.wait()

    monkeypatch.setattr(adapter, "handle_message", stops_slowly)
    await control(fake, "/stop")
    await until(lambda: len(events) == 2)
    await control(fake, "/stop", "c2")
    await fake.agent({"type": "user.turn", "session_id": "s1", "turn_id": "t41", "text": "Next", "surface": "text",
                      "started_at": "x", "committed_at": "x"})
    await asyncio.sleep(0.1)
    assert len(events) == 2
    await adapter.on_processing_complete(running, ProcessingOutcome.CANCELLED)
    ended.set()
    await until(lambda: len(events) == 3)
    assert events[2].message_id == "ch_1/t41" and frames(fake, "done", "t41") == []
    assert await answered(fake, "c2") == ("completed", twring.NOTHING_RUNS)


async def test_a_stop_that_hangs_does_not_hold_later_messages_for_ever(linked, monkeypatch):
    monkeypatch.setattr(twring, "STOP_HOLD_S", 0.1)
    adapter, fake, events = linked
    await typed_run(linked)

    async def hangs(event):
        events.append(event)
        if event.text == "/stop":
            await asyncio.sleep(60)

    monkeypatch.setattr(adapter, "handle_message", hangs)
    await control(fake, "/stop")
    await until(lambda: len(events) == 2)
    await turn(fake, events, "Next", surface="text", turn_id="t41")


async def test_a_commands_channel_touches_nothing_else(linked, gate, monkeypatch):
    """Its opening and closing leave the running turn, its card and a waiting new conversation alone."""
    adapter, fake, events = linked
    await typed_run(linked)
    await card(linked, gate)
    waiting = asyncio.Event()

    async def fresh(channel):
        await waiting.wait()

    monkeypatch.setattr(adapter, "_start_fresh", fresh)
    await open_fresh(fake, "ch_2")
    await until(lambda: "ch_2" in adapter._fresh)
    await control(fake, "/status")
    await until(lambda: len(events) == 2)
    await adapter.send("owner", "Busy", reply_to="cc_c1/c1")
    await answered(fake)
    await fake.send({"type": "channel.close", "channel": "cc_c1"})
    await until(lambda: "cc_c1" not in adapter._channels)
    assert "ch_2" in adapter._fresh and "req1" in adapter._approvals and adapter._opened_as.keys() == {"ch_1", "ch_2"}
    assert frames(fake, "approval.resolved") == [] and frames(fake, "done", "t40") == [] and adapter._orphan_text == {}
    waiting.set()
    await decide(fake, "req1", "approve")
    assert gate.answers == [(TWRING_SESSION, "once", "req1")]


async def test_a_command_that_fails_says_so_without_its_words(linked, monkeypatch, caplog):
    caplog.set_level("INFO")
    adapter, fake, _ = linked
    await typed_run(linked)

    async def broken(event):
        raise RuntimeError(f"secret {event.text}")

    monkeypatch.setattr(adapter, "handle_message", broken)
    await control(fake, "/status hunter2")
    assert (await answered(fake))[0] == "failed"
    assert "hunter2" not in caplog.text


@pytest.mark.parametrize("how", ["link", "channel", "cancel"])
async def test_a_command_whose_channel_goes_away_is_forgotten(linked, monkeypatch, how):
    monkeypatch.setattr(twring, "CONTROL_REPLY_S", 0.2)
    adapter, fake, events = linked
    await typed_run(linked)
    await control(fake, "/status")
    await until(lambda: len(events) == 2)
    if how == "link":
        adapter._drop_open_turns()
    elif how == "channel":
        await fake.send({"type": "channel.close", "channel": "cc_c1"})
    else:
        await fake.send({"type": "channel.message", "channel": "cc_c1", "message": {
            "type": "turn.cancel", "turn_id": "c1", "reason": "timeout"}})
    await until(lambda: adapter._controls == {})
    await asyncio.sleep(0.3)
    assert [d["status"] for d in frames(fake, "done", "c1")] == (["cancelled"] if how == "cancel" else [])
    assert len(events) == 2  # no `/stop` for the job
    if how != "link":
        assert frames(fake, "done", "t40") == [] and adapter._orphan_text == {} and adapter._stopped == set()
        await adapter.send("owner", "The answer.", reply_to="ch_1/t40")
        await fake.wait_for(lambda m: m["type"] == "text.delta" and m["turn_id"] == "t40")


@pytest.mark.parametrize("command, choice", [("/approve", "once"), ("/deny", "deny"), ("/deny not now", "deny")])
async def test_a_typed_answer_is_for_the_waiting_card_only_once(linked, gate, unread, monkeypatch, caplog, command, choice):
    caplog.set_level("INFO")
    adapter, fake, events = linked
    resumed = []
    monkeypatch.setattr(adapter, "resume_typing_for_chat", resumed.append)
    await typed_run(linked)
    await card(linked, gate)
    await control(fake, command)
    status, text = await answered(fake)
    assert (status, text) == ("completed", "Denied. Your note was not passed on." if "now" in command else "")
    assert gate.answers == [(TWRING_SESSION, choice, "req1")] and resumed == ["owner"]
    (closed,) = frames(fake, "approval.resolved")
    assert (closed["turn_id"], closed["by"], closed["decision"]) == ("t40", "owner", "approve" if choice == "once" else "deny")
    # The same turn again, a second command, and a tap: nothing more is granted.
    await control(fake, command, channel="cc_c1")
    await control(fake, "/approve", "c2")
    assert (await answered(fake, "c2"))[1] == twring.NOTHING_WAITS
    await fake.agent({"type": "approval.decision", "turn_id": "t40", "approval_id": "req1", "decision": "approve"})
    await asyncio.sleep(0.05)
    assert len(gate.answers) == 1 and len(events) == 1  # Hermes's own /approve never ran
    assert "rm -rf" not in caplog.text and "not now" not in caplog.text


async def test_a_typed_answer_reaches_a_request_the_transport_holds(linked, unread):
    _, fake, _ = linked
    await typed_run(linked)
    asking = ask_transport("req1")
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    await until(lambda: "req1" in linked[0]._card_at)
    await control(fake, "/approve")
    assert await asking == "approve" and await answered(fake) == ("completed", "")


@pytest.mark.parametrize("command", ["/approve session", "/approve always", "/approve all", "/approve req1", "/deny all"])
async def test_an_answer_with_more_than_one_meaning_changes_nothing(linked, gate, unread, command):
    _, fake, _ = linked
    await typed_run(linked)
    await card(linked, gate)
    await control(fake, command)
    assert (await answered(fake))[1] == (twring.DENY_ALONE if "deny" in command else twring.APPROVE_ALONE)
    assert gate.answers == [] and frames(fake, "approval.resolved") == [] and "req1" in gate.waiting


@pytest.mark.parametrize("command", ["/approve", "/deny"])
async def test_with_nothing_waiting_an_answer_says_so(linked, gate, command):
    _, fake, events = linked
    await typed_run(linked)
    await control(fake, command)
    assert await answered(fake) == ("completed", twring.NOTHING_WAITS)
    assert gate.answers == [] and len(events) == 1


async def test_an_answer_never_lands_on_a_request_that_only_just_appeared(linked, gate):
    _, fake, _ = linked
    await typed_run(linked)
    await card(linked, gate)
    await control(fake, "/approve")
    assert (await answered(fake))[1] == twring.JUST_ASKED and gate.answers == []
    await control(fake, "/deny", "c2")  # a no is always safe
    await answered(fake, "c2")
    assert gate.answers == [(TWRING_SESSION, "deny", "req1")]


async def test_a_card_still_going_out_can_not_be_approved(linked, gate, unread, monkeypatch):
    adapter, fake, _ = linked
    await typed_run(linked)
    real_emit = adapter._emit
    sending, go = asyncio.Event(), asyncio.Event()

    async def slow_emit(turn, events):
        if any(e["type"] == "approval.required" for e in events):
            sending.set()
            await go.wait()  # a busy socket
        return await real_emit(turn, events)

    monkeypatch.setattr(adapter, "_emit", slow_emit)
    gate.ask("req1")
    asking = asyncio.create_task(adapter._send_exec_approval_prompt(approval()))
    await sending.wait()
    await control(fake, "/approve")
    assert (await answered(fake))[1] == twring.JUST_ASKED
    go.set()
    assert (await asking).success and gate.answers == []


async def test_a_card_that_came_after_the_command_was_typed_can_not_be_approved(linked, gate, unread):
    adapter, fake, _ = linked
    await typed_run(linked)
    channel = await open_control(fake, "c1")
    await until(lambda: channel in adapter._channels)
    await card(linked, gate)
    await control(fake, "/approve", channel=channel)
    assert (await answered(fake))[1] == twring.JUST_ASKED and gate.answers == []


@pytest.mark.parametrize("text", ["/new", "Hello", ""])
async def test_a_control_turn_with_no_command_of_ours_fails_by_itself(linked, text):
    adapter, fake, events = linked
    await typed_run(linked)
    await control(fake, text)
    assert await answered(fake) == ("failed", "")
    assert len(events) == 1 and list(adapter._turns) == ["ch_1/t40"] and frames(fake, "done", "t40") == []


async def test_a_card_whose_request_ended_first_is_never_shown_as_allowed(linked, gate, unread):
    _, fake, _ = linked
    await typed_run(linked)
    await card(linked, gate)
    gate.waiting.clear()
    await control(fake, "/approve")
    assert (await answered(fake))[1] == "That request had already ended, so nothing was approved."
    assert [(c["decision"], c["by"]) for c in frames(fake, "approval.resolved")] == [("deny", "timeout")]


@pytest.mark.parametrize("command, choice, reply", [("/approve", "once", "Approved, once."), ("/deny", "deny", "Denied.")])
async def test_a_request_too_long_for_a_card_is_answered_by_its_id(linked, gate, unread, command, choice, reply):
    _, fake, _ = linked
    await typed_run(linked)
    await in_words(linked, gate)
    await control(fake, command)
    assert await answered(fake) == ("completed", reply)
    assert gate.answers == [(TWRING_SESSION, choice, "req1")]
    await control(fake, "/approve", "c2")
    assert (await answered(fake, "c2"))[1] == twring.NOTHING_WAITS and len(gate.answers) == 1


async def test_a_request_not_shown_whole_can_not_be_approved(linked, gate, unread):
    _, fake, _ = linked
    await typed_run(linked)
    await in_words(linked, gate, shown=False)
    await control(fake, "/approve")
    assert (await answered(fake))[1] == twring.NOT_APPROVED_HERE and gate.answers == []
    await control(fake, "/deny", "c2")
    assert (await answered(fake, "c2"))[1] == "Denied." and gate.answers == [(TWRING_SESSION, "deny", "req1")]


@pytest.mark.parametrize("before, shown", [(19_900, False), (9_600, False), (9_000, True)])
async def test_a_command_the_phone_shows_cut_can_not_be_approved(linked, gate, unread, before, shown):
    """Twring keeps 20,000 UTF-16 units of a turn's reply: an emoji is two."""
    adapter, fake, _ = linked
    await typed_run(linked)
    await adapter.send("owner", ("x" if before == 19_900 else "\U0001f600") * before)
    await in_words(linked, gate, command="rm " + "y" * 900)
    await control(fake, "/approve")
    assert (await answered(fake))[1] == ("Approved, once." if shown else twring.NOT_APPROVED_HERE)
    assert len(gate.answers) == shown


async def test_a_command_that_never_went_out_can_not_be_approved(linked, gate, unread, monkeypatch):
    adapter, fake, _ = linked
    await typed_run(linked)
    real_emit = adapter._emit

    async def lossy(turn, events):
        return False if any(e["type"] == "text.delta" for e in events) else await real_emit(turn, events)

    monkeypatch.setattr(adapter, "_emit", lossy)
    await in_words(linked, gate)
    monkeypatch.setattr(adapter, "_emit", real_emit)
    await control(fake, "/approve")
    assert (await answered(fake))[1] == twring.NOT_APPROVED_HERE and gate.answers == []


async def test_a_yes_hermes_refuses_leaves_the_request_for_a_no(linked, gate, unread, monkeypatch):
    import tools.approval

    _, fake, _ = linked
    await typed_run(linked)
    await in_words(linked, gate)
    monkeypatch.setattr(tools.approval, "approve_gateway_text_requests", lambda *a: None, raising=False)
    await control(fake, "/approve")
    assert (await answered(fake))[1] == twring.NOT_APPROVED_HERE and gate.answers == []
    await control(fake, "/deny", "c2")
    assert (await answered(fake, "c2"))[1] == "Denied." and gate.answers == [(TWRING_SESSION, "deny", "req1")]


async def test_with_several_waiting_a_yes_grants_nothing_and_a_no_takes_the_card(linked, gate, unread):
    _, fake, _ = linked
    await typed_run(linked)
    await card(linked, gate, "req1")
    await in_words(linked, gate, "req2")
    await control(fake, "/approve")
    assert (await answered(fake))[1].startswith(twring.SEVERAL_WAIT) and gate.answers == []
    await control(fake, "/deny", "c2")
    assert (await answered(fake, "c2"))[1] == "Denied. Another request is still waiting."
    await control(fake, "/approve", "c3")
    assert (await answered(fake, "c3"))[1] == "Approved, once."
    assert gate.answers == [(TWRING_SESSION, "deny", "req1"), (TWRING_SESSION, "once", "req2")]


async def test_a_phone_card_is_answered_with_its_buttons(linked, gate, unread, monkeypatch):
    _, fake, _ = linked
    await hold(linked, monkeypatch)
    await control(fake, "/approve")
    assert (await answered(fake))[1] == twring.USE_THE_BUTTONS


@pytest.mark.parametrize("text", ["/stop", "/approve", "/status"])
async def test_the_same_words_as_a_normal_turn_go_to_hermes_as_before(linked, gate, text):
    adapter, fake, events = linked
    event = await turn(fake, events, text, surface="text", turn_id="t50")
    assert text in event.text and adapter._controls == {} and "ch_1/t50" in adapter._turns
    assert frames(fake, "done") == []


@pytest.mark.parametrize(
    "choice, decision, by",
    [("once", "approve", "owner"), ("always", "approve", "owner"), ("deny", "deny", "owner"), (None, "deny", "cancelled")],
)
async def test_a_card_answered_somewhere_else_shows_what_really_happened(linked, gate, monkeypatch, choice, decision, by):
    import hooks as plugin_hooks

    monkeypatch.setattr(twring, "CHOICE_S", 0.1)
    _, fake, _ = linked
    await typed_run(linked)
    await card(linked, gate)

    def on_the_agents_thread():
        for observer in gate.waiting.pop("req1"):
            observer("resolved")
        if choice is not None:  # None: a Hermes that never says with what
            plugin_hooks._on_post_approval_response(
                session_key=TWRING_SESSION, command="rm", choice=choice, surface="gateway"
            )

    await asyncio.to_thread(on_the_agents_thread)
    await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    await asyncio.sleep(0.2)
    assert [(c["decision"], c["by"]) for c in frames(fake, "approval.resolved")] == [(decision, by)]


@pytest.mark.parametrize("command, length", [("/approve", 20), ("/deny", 20), ("/approve", 700), ("/deny", 700)])
async def test_hermes_itself_takes_the_typed_answer(linked, unread, monkeypatch, command, length):
    """Hermes's real wait and card template, with a card and with its own words."""
    try:
        from tools import approval_context as context
        from tools.approval_gateway_wait import _await_gateway_decision
    except ImportError:  # moved in newer Hermes
        from approval import context
        from approval.gateway_wait import _await_gateway_decision

    adapter, fake, _ = linked
    monkeypatch.setattr(context, "_get_approval_timeout", lambda: 20)
    await typed_run(linked)
    loop, shown = asyncio.get_running_loop(), asyncio.Event()

    async def ask(data):
        result = await adapter.send_exec_approval(
            "owner", data["command"], TWRING_SESSION, description=data["description"], request_id=data["request_id"]
        )
        assert result.success is (length < 200)
        if not result.success:
            await adapter.send("owner", f"Run this?\n{data['command']}", metadata={"is_approval_prompt": True})
        shown.set()

    def notify(data):
        asyncio.run_coroutine_threadsafe(ask(data), loop).result(5)

    data = {"command": "rm " + "x" * length, "description": "Deletes", "pattern_key": "rm", "pattern_keys": ["rm"]}
    waiting = asyncio.create_task(asyncio.to_thread(_await_gateway_decision, TWRING_SESSION, notify, data))
    await asyncio.wait_for(shown.wait(), 10)
    await control(fake, command)
    assert (await asyncio.wait_for(waiting, 10))["choice"] == ("once" if command == "/approve" else "deny")
    assert (await answered(fake))[0] == "completed"


@pytest.mark.parametrize("choice, decision", [("once", "approve"), ("session", "approve"), ("deny", "deny")])
async def test_hermes_itself_answered_somewhere_else_shows_on_the_card(linked, monkeypatch, choice, decision):
    """Hermes's real wait, answered as Telegram or the terminal would: which request and which answer
    reach the card from the same thread."""
    try:
        from tools import approval_context as context
        from tools.approval_gateway_wait import _await_gateway_decision
    except ImportError:  # moved in newer Hermes
        from approval import context
        from approval.gateway_wait import _await_gateway_decision
    import hooks as plugin_hooks
    from tools.approval import resolve_gateway_approval

    adapter, fake, _ = linked

    def fire(name, **kwargs):  # Hermes's plugin manager is not running here
        if name == "post_approval_response":
            plugin_hooks._on_post_approval_response(**kwargs)

    monkeypatch.setattr(twring, "CHOICE_S", 60.0)
    monkeypatch.setattr(context, "_fire_approval_hook", fire)
    monkeypatch.setattr(context, "_get_approval_timeout", lambda: 20)
    await typed_run(linked)
    loop = asyncio.get_running_loop()

    def notify(data):
        sending = adapter.send_exec_approval("owner", data["command"], TWRING_SESSION, request_id=data["request_id"])
        assert asyncio.run_coroutine_threadsafe(sending, loop).result(5).success

    data = {"command": "rm -rf build", "description": "Deletes files", "pattern_key": "rm", "pattern_keys": ["rm"]}
    waiting = asyncio.create_task(asyncio.to_thread(_await_gateway_decision, TWRING_SESSION, notify, data))
    await fake.wait_for(lambda m: m["type"] == "approval.required")
    assert resolve_gateway_approval(TWRING_SESSION, choice)
    assert (await asyncio.wait_for(waiting, 10))["choice"] == choice
    await fake.wait_for(lambda m: m["type"] == "approval.resolved")
    (closed,) = frames(fake, "approval.resolved")
    assert (closed["decision"], closed["by"]) == (decision, "owner")


async def test_hermes_itself_stops_a_busy_run(linked, monkeypatch):
    """Hermes's real handle_message with a session at work, and a handler that works until cancelled."""
    adapter, fake, _ = linked
    seen, started = [], asyncio.Event()

    async def handler(event):
        seen.append(event.get_command())
        if event.get_command() == "stop":
            event.accept_interrupt()
            return "Stopped by Hermes."
        if event.get_command() == "status":
            return "Busy."
        started.set()
        if "Next" in event.text:
            return "All good."
        await asyncio.sleep(30)
        return "an answer nobody should see"

    async def message(turn_id, text):
        await fake.agent({"type": "user.turn", "session_id": "s1", "turn_id": turn_id, "text": text, "surface": "text",
                          "started_at": "x", "committed_at": "x"})
        await asyncio.wait_for(started.wait(), 15)

    monkeypatch.setattr(adapter, "handle_message", type(adapter).handle_message.__get__(adapter))
    monkeypatch.setattr(adapter, "_message_handler", handler)
    await message("t40", "Clean up")
    await control(fake, "/status", "c1")
    assert await answered(fake, "c1") == ("completed", "Busy.")
    assert frames(fake, "done", "t40") == []
    await control(fake, "/stop now", "c2")
    assert await answered(fake, "c2") == ("completed", "Stopped by Hermes.")
    assert (await answered(fake, "t40")) == ("cancelled", "")
    await until(lambda: all(task.done() for task in adapter._runs), timeout=10)
    started.clear()
    await message("t41", "Next")  # runs as usual
    assert await answered(fake, "t41") == ("completed", "All good.") and seen == [None, "status", "stop", None]
    await until(lambda: all(task.done() for task in adapter._runs), timeout=10)


async def test_hermes_itself_answers_status_and_stop(linked, runner, monkeypatch):
    """The real command handlers, with nothing running: their words come back on the command's turn."""
    adapter, fake, _ = linked
    monkeypatch.setattr(adapter, "handle_message", type(adapter).handle_message.__get__(adapter))
    monkeypatch.setattr(twring, "CONTROL_REPLY_S", 60.0)
    # The plugin answers an idle `/stop` itself, so nothing newer can be stopped by it.
    for turn_id, text in (("c1", "/status"), ("c2", "/stop")):
        await control(fake, text, turn_id)
        await until(lambda: frames(fake, "done", turn_id), timeout=60)
        status, words = await answered(fake, turn_id)
        assert status == "completed" and words.strip()


# Questions with fixed answers, against Hermes's own clarify queue.

takes_choices = pytest.mark.parametrize("server_features", [["choices"]], indirect=True)
CITY = ["Chennai (Recommended)", "Pune"]


class Asked:
    """One question as Hermes asks it: registered, sent, then waited for on the agent's thread."""

    def __init__(self, linked, monkeypatch, choices=CITY, wait_s=20, **more):
        from tools import clarify_gateway

        self.adapter, self.fake, _ = linked
        self.gateway, self.choices, self.wait_s = clarify_gateway, choices, wait_s
        self.sent = []
        monkeypatch.setattr(clarify_gateway, "get_clarify_timeout", lambda: wait_s)

        async def send(chat_id, content, *args, **kwargs):
            self.sent.append(content)
            return twring.SendResult(success=True)

        monkeypatch.setattr(self.adapter, "send", send)
        self.multi = more.get("multi", False)

    async def ask(self, clarify_id="q1", question="Which city?"):
        self.entry = self.gateway.register(clarify_id, TWRING_SESSION, question, self.choices, self.multi)
        result = await self.adapter.send_clarify("owner", question, self.choices, clarify_id, TWRING_SESSION, None)
        assert result.success
        self.answer = asyncio.get_running_loop().run_in_executor(
            None, self.gateway.wait_for_response, clarify_id, float(self.wait_s)
        )

    async def reply(self, kind="choice.answer", turn_id="t50", choice_id="q1", **fields):
        await self.fake.agent({"type": kind, "turn_id": turn_id, "choice_id": choice_id, **fields})

    def outcomes(self):
        return [m["outcome"] for m in frames(self.fake, "choice.resolved")]


async def choice_turn(linked, turn_id="t50", app=("choices",), surface="text"):
    adapter, fake, events = linked
    event = await turn(fake, events, "plan", surface=surface, turn_id=turn_id, app_features=list(app))
    await adapter.on_processing_start(event)
    return event


@takes_choices
@pytest.mark.parametrize(
    "multi, reply, answer",
    [
        (False, {"option_ids": ["o0"]}, "Chennai (Recommended)"),
        (True, {"option_ids": ["o0", "o1"]}, '["Chennai (Recommended)", "Pune"]'),
        (False, {"option_ids": [], "other": "2"}, "2"),
        (True, {"option_ids": [], "other": "Neither"}, "Neither"),
    ],
)
async def test_a_question_is_a_card_and_its_answer_reaches_hermes_once(linked, monkeypatch, multi, reply, answer):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch, multi=multi)
    await asked.ask()
    await asked.fake.wait_for(lambda m: m["type"] == "choice.required")
    assert asked.sent == []
    # An answer to another question, or to an option it never had, is not taken.
    await asked.reply(choice_id="q0", option_ids=["o1"])
    await asked.reply(turn_id="t9", option_ids=["o1"])
    await asked.reply(option_ids=["o7"])
    await asked.reply(**reply)
    await asked.reply(option_ids=["o1"])
    assert await asyncio.wait_for(asked.answer, 5) == answer
    await asked.fake.wait_for(lambda m: m["type"] == "choice.resolved")
    await asyncio.sleep(0.05)
    assert asked.outcomes() == ["answered"]


@takes_choices
async def test_skip_typed_on_the_card_is_what_hermes_calls_skipped(linked, monkeypatch):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch)
    await asked.ask()
    await asked.reply(option_ids=[], other="Skip")
    assert await asyncio.wait_for(asked.answer, 5) == getattr(asked.gateway, "SKIPPED", "Skip")


@takes_choices
@pytest.mark.parametrize("why", ["app", "call", "many", "long", "short wait", "second", "no entry"])
async def test_a_question_the_card_cannot_show_goes_as_hermes_own_text(linked, monkeypatch, why):
    await choice_turn(
        linked, app=() if why == "app" else ("choices",), surface="call" if why == "call" else "text"
    )
    choices = {"many": [str(n) for n in range(11)], "long": ["x" * 81, "b"]}.get(why, CITY)
    asked = Asked(linked, monkeypatch, choices=choices, wait_s=5 if why == "short wait" else 20)
    if why == "second":
        await asked.ask("q0")
    if why == "no entry":
        assert (await asked.adapter.send_clarify("owner", "Which?", CITY, "gone", TWRING_SESSION)).success
    else:
        await asked.ask()
    await asyncio.sleep(0.05)
    assert len(asked.sent) == 1
    assert len(frames(asked.fake, "choice.required")) == (1 if why == "second" else 0)
    asked.gateway.clear_session(TWRING_SESSION)


async def test_an_older_server_is_never_sent_a_question_card(linked, monkeypatch):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch)
    await asked.ask()
    assert len(asked.sent) == 1 and frames(asked.fake, "choice.required") == []
    asked.gateway.clear_session(TWRING_SESSION)


@takes_choices
@pytest.mark.parametrize("how, outcome", [("timeout", "expired"), ("reset", "cancelled"), ("typed", "answered")])
async def test_a_question_hermes_ends_itself_closes_its_card(linked, monkeypatch, how, outcome):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch, wait_s=20)
    asked.wait_s = 0.2 if how == "timeout" else 20
    await asked.ask()
    if how == "reset":
        asked.gateway.clear_session(TWRING_SESSION)
    elif how == "typed":
        asked.gateway.resolve_gateway_clarify("q1", "Pune")
    await asyncio.wait_for(asked.answer, 5)
    retire = getattr(type(asked.adapter), "retire_clarify_card")  # as Hermes looks for it
    await retire(asked.adapter, "other", "Expired")
    await retire(asked.adapter, "q1", "Expired")
    await retire(asked.adapter, "q1", "Expired")
    await asked.fake.wait_for(lambda m: m["type"] == "choice.resolved")
    assert asked.outcomes() == [outcome]


@takes_choices
async def test_a_tap_that_comes_after_hermes_gave_up_says_so(linked, monkeypatch):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch)
    asked.wait_s = 0.1
    await asked.ask()
    assert await asyncio.wait_for(asked.answer, 5) is None
    await asked.reply(option_ids=["o0"])
    await asked.fake.wait_for(lambda m: m["type"] == "choice.resolved")
    assert asked.outcomes() == ["expired"]


@takes_choices
async def test_a_question_twring_withdraws_frees_hermes_and_the_next_one_can_follow(linked, monkeypatch):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch)
    await asked.ask()
    await asked.reply("choice.cancel")
    assert await asyncio.wait_for(asked.answer, 5) == ""
    await asked.adapter.retire_clarify_card("q1", "Expired")
    assert asked.outcomes() == []
    await asked.ask("q2")
    await asked.reply(choice_id="q2", option_ids=["o1"])
    assert await asyncio.wait_for(asked.answer, 5) == "Pune"


@takes_choices
async def test_a_dropped_link_leaves_hermes_waiting_for_a_typed_answer(linked, monkeypatch):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch)
    await asked.ask()
    asked.fake.connected.clear()
    await asked.fake.socket.close(code=1012)
    await until(lambda: asked.adapter._choice is None)
    assert not asked.answer.done() and asked.entry.awaiting_text
    asked.gateway.resolve_gateway_clarify("q1", "Pune")
    assert await asyncio.wait_for(asked.answer, 5) == "Pune"


@takes_choices
async def test_a_stopped_turn_takes_no_more_answers(linked, monkeypatch):
    await choice_turn(linked)
    asked = Asked(linked, monkeypatch)
    await asked.ask()
    await asked.fake.agent({"type": "turn.cancel", "turn_id": "t50", "reason": "superseded"})
    await until(lambda: asked.adapter._choice is None)
    await asked.reply(option_ids=["o0"])
    await asyncio.sleep(0.05)
    assert asked.entry.response is None and asked.outcomes() == []
    asked.gateway.clear_session(TWRING_SESSION)


async def test_the_link_lists_hermes_own_commands(linked):
    commands = linked[1].received[0]["commands"]
    names = [one["name"] for one in commands]
    assert names[:4] == ["new", "stop", "status", "help"] and not {"restart", "update", "yolo"} & set(names)
    assert all(0 < len(one["description"]) <= 80 for one in commands)
