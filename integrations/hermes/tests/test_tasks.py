"""The work-list tools (ADR-064): what goes to Twring, and what Hermes is told when it did not save."""

import asyncio
import json
import logging
import time
from types import SimpleNamespace

import httpx
import pytest

import tools
import twring_calls
import twring_outbound
import twring_tasks

TOKEN = "cct_" + "a" * 43
PATH = "/v1/connectors/tasks"
ONE = "t-" + "1" * 24
GONE = "t-" + "2" * 24
CALL = "3f0c5a52-8f5c-4c0e-9d39-5f4c2f1f7a11"


@pytest.fixture
def server(monkeypatch):
    """A fake Twring server: `answer` gets the request's body and returns (or raises) the answer."""
    state = SimpleNamespace(calls=[], answer=None)

    def saved(body):
        return httpx.Response(201, json={"key": body["key"], "state": body.get("state", "working"), "created": True})

    state.answer = saved

    async def handler(request):
        assert request.url.path == PATH
        assert request.headers["authorization"] == f"Bearer {TOKEN}"
        body = json.loads(request.content) if request.method == "POST" else dict(request.url.params)
        state.calls.append(body)
        result = state.answer(body)
        return await result if asyncio.iscoroutine(result) else result

    monkeypatch.setattr(
        twring_outbound, "_client",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=False),
    )
    monkeypatch.setenv("TWRING_TOKEN", TOKEN)
    monkeypatch.delenv("TWRING_SERVER", raising=False)
    twring_tasks._titles.clear()
    return state


def refusal(status, code):
    return lambda body: httpx.Response(status, json={"error": {"code": code, "message": "No.", "request_id": "r"}})


def task(**args):
    return json.loads(twring_tasks.TOOLS["twring_task"][0](args))


def tasks():
    return json.loads(twring_tasks.TOOLS["twring_tasks"][0]({}, session_id="s"))


def test_a_request_is_written_down_and_its_name_comes_back(server):
    result = task(title="Send the Acme invoice", state="working")
    assert result == {"saved": True, "task": result["task"], "state": "working"}
    assert server.calls == [
        {"local_agent": "hermes", "key": result["task"], "title": "Send the Acme invoice", "state": "working"}
    ]


def test_the_same_request_said_twice_is_one_task_and_its_words_are_not_in_the_name(server):
    names = {task(title=t)["task"] for t in ("Send the Acme invoice", "  send the ACME\ninvoice. ", "Send the Acme invoice!")}
    assert len(names) == 1
    [name] = names
    assert twring_tasks.KEY_PATTERN.fullmatch(name)
    assert not any(word in name.lower() for word in ("send", "acme", "invoice"))


@pytest.mark.parametrize("one,other", [("Learn C", "Learn C++"), ("Learn C", "Learn C#"), ("Pay 1.5", "Pay 15"), ("கடை", "கடி"), ("🙂", "🙁"), ("?", "!")])
def test_different_requests_are_different_tasks(one, other):
    assert twring_tasks.key_for(one) != twring_tasks.key_for(other)


def test_long_requests_that_differ_only_at_the_end_stay_apart(server):
    long = "Check every page of the site for broken links and write each one down " * 3
    assert task(title=long + "today")["task"] != task(title=long + "tomorrow")["task"]


def test_long_text_is_cut_at_a_word_to_what_twring_takes(server):
    assert task(title="word " * 60, note="again " * 90)["saved"] is True
    [body] = server.calls
    assert len(body["title"]) <= 140 and body["title"].endswith("word\u2026")
    assert len(body["note"]) <= 280 and body["note"].endswith("again\u2026")


def test_a_cut_counts_as_twring_counts_and_handles_text_with_no_spaces(server):
    task(title="🙂" * 200, note="x" * 1000)
    [body] = server.calls
    assert len(body["title"].encode("utf-16-le")) // 2 <= 140
    assert len(body["note"]) == 280


def test_hidden_and_broken_characters_are_taken_out(server):
    task(title="Pay\u202e the\u200b \ud800bill\x07", note="one\ntwo")
    assert server.calls[0]["title"] == "Pay the bill" and server.calls[0]["note"] == "one two"


def test_an_update_by_name_carries_the_title_twring_may_need_again(server):
    name = task(title="Send the invoice")["task"]
    assert task(task=name, state="done", note="It is in your chat.") == {"saved": True, "task": name, "state": "done"}
    assert server.calls[1] == {
        "local_agent": "hermes", "key": name, "title": "Send the invoice", "state": "done", "note": "It is in your chat."
    }


def test_a_title_read_from_the_list_is_carried_too(server):
    server.answer = lambda body: httpx.Response(
        200, json={"tasks": [{"key": ONE, "title": "Back up", "state": "working", "updated_at": "2026-12-26T10:00:00.000Z"}]}
    )
    tasks()
    server.answer = lambda body: httpx.Response(200, json={"key": ONE, "state": "stopped", "created": False})
    assert task(task=ONE, state="stopped")["saved"] is True
    assert server.calls[1]["title"] == "Back up"


def test_an_unknown_name_with_no_title_sends_none_and_asks_for_it(server):
    server.answer = refusal(404, "task_not_found")
    result = task(task=GONE, state="done")
    assert "title" not in server.calls[0]
    assert result["saved"] is False and result["why"] == "task_not_found" and "title" in result["say"]


def test_the_title_given_as_the_name_finds_the_same_task(server):
    assert task(title="Send the invoice")["task"] == task(task="Send the invoice", state="done")["task"]


def test_a_name_made_of_words_never_leaves_this_computer(server):
    for name in ("send-invoice", "acme.invoice:1", "t-invoice"):
        task(task=name, title="Send the invoice")
    assert all(twring_tasks.KEY_PATTERN.fullmatch(body["key"]) for body in server.calls)
    assert "invoice" not in "".join(body["key"] for body in server.calls)


def test_empty_text_counts_as_left_out(server):
    assert task(title="Send the invoice", task="", state="", note=" ")["saved"] is True
    assert set(server.calls[0]) == {"local_agent", "key", "title"}


def test_a_task_the_owner_took_off_is_left_off_unless_asked_for_again(server):
    server.answer = lambda body: httpx.Response(
        200, json={"key": body["key"], "state": "working", "created": False, **({} if body.get("reopen") else {"removed": True})}
    )
    result = task(title="Send the invoice", state="working")
    assert result["saved"] is False and result["why"] == "removed"
    assert "Leave it off" in result["say"] and "`again`" in result["say"]
    assert "reopen" not in server.calls[0]
    assert task(task=result["task"], again=True) == {"saved": True, "task": result["task"], "state": "working"}
    assert server.calls[1]["reopen"] is True
    assert (server.calls[1]["title"], server.calls[1]["state"]) == ("Send the invoice", "working")


def test_again_without_any_title_asks_for_one_and_sends_nothing(server):
    assert task(task=ONE, again=True)["why"] == "task_not_found"
    assert server.calls == []


def ended(body, state="done"):
    return httpx.Response(200, json={"key": body["key"], "state": body.get("state", state), "created": False})


@pytest.mark.parametrize("state", ["done", "stopped"])
def test_a_request_made_again_after_it_ended_is_open_again(server, state):
    server.answer = lambda body: ended(body, state)
    result = task(title="Send the invoice")
    assert result == {"saved": True, "task": result["task"], "state": "working"}
    first, second = server.calls
    assert "state" not in first and second == {**first, "state": "working"}


@pytest.mark.parametrize(
    "second,why,say",
    [
        (refusal(409, "tasks_full"), "tasks_full", "Finish or stop something first"),
        (refusal(401, "connector_invalid"), "unauthorized", "hermes twring link"),
        (lambda body: httpx.Response(503), "unsure", "state working"),
        (lambda body: httpx.Response(200, json={}), "unsure", "state working"),
    ],
)
def test_a_request_that_could_not_be_opened_again_is_not_saved(server, second, why, say):
    server.answer = lambda body: second(body) if "state" in body else ended(body)
    result = task(title="Send the invoice")
    assert result["saved"] is False and result["why"] == why and say in result["say"]


def test_opening_again_shares_the_one_deadline(server, monkeypatch):
    monkeypatch.setattr(twring_tasks, "WAIT_S", 0.4)

    async def silent():
        await asyncio.sleep(30)

    server.answer = lambda body: silent() if "state" in body else ended(body)
    started = time.monotonic()
    result = task(title="Send the invoice")
    assert result["why"] == "unsure" and "state working" in result["say"]
    assert time.monotonic() - started < 1.5


def test_a_title_for_a_task_that_waits_for_the_owner_leaves_it_waiting(server):
    server.answer = lambda body: ended(body, "needs_you")
    assert task(title="Send the invoice", note="Which one?")["state"] == "needs_you"
    assert len(server.calls) == 1


@pytest.mark.parametrize("named", [{"task": ONE}, {"title": "Send the invoice"}])
def test_a_note_on_an_ended_task_does_not_open_it(server, named):
    server.answer = ended
    result = task(**named, note="The file is in your chat.")
    assert result["saved"] is True and result["state"] == "done" and len(server.calls) == 1


@pytest.mark.parametrize(
    "status,code,why",
    [
        (404, "not_found", "not_found"),
        (409, "tasks_full", "tasks_full"),
        (409, "private_chat", "private_chat"),
        (403, "session_scoped", "session_scoped"),
        (429, "rate_limited", "rate_limited"),
        (429, "too_many_requests", "rate_limited"),
        (400, "bad_request", "bad_request"),
        (401, "unauthorized", "unauthorized"),
    ],
)
def test_a_refusal_never_reads_as_saved_and_points_to_the_file(server, status, code, why):
    server.answer = refusal(status, code)
    result = task(title="Send the invoice")
    assert result["saved"] is False and result["why"] == why
    assert result["say"].startswith("Not saved") and "requests file" in result["say"]
    assert len(server.calls) == 1


def test_a_lost_answer_is_tried_once_more_as_the_same_task(server):
    def flaky(body):
        if len(server.calls) == 1:
            raise httpx.ReadError("gone")
        return httpx.Response(200, json={"key": body["key"], "state": "working", "created": False})

    server.answer = flaky
    assert task(title="Send the invoice")["saved"] is True
    assert server.calls[0] == server.calls[1]


@pytest.mark.parametrize(
    "answer",
    [
        lambda body: httpx.Response(503, text="restarting"),
        lambda body: httpx.Response(200, text="<html>"),
        lambda body: httpx.Response(200, json={"key": "other", "state": "working"}),
        lambda body: httpx.Response(200, json=["x"]),
    ],
)
def test_an_answer_that_cannot_be_trusted_is_not_a_save(server, answer):
    server.answer = answer
    result = task(title="Send the invoice")
    assert result["saved"] is False and result["why"] == "unsure"
    assert "may not be saved" in result["say"] and "same `task`" in result["say"]


def test_a_save_on_the_second_try_counts_even_when_closing_up_hangs(server, monkeypatch):
    real = twring_outbound._run

    def slow_to_close(call):
        real(call)
        time.sleep(3)

    def flaky(body):
        if len(server.calls) == 1:
            raise httpx.ConnectTimeout("slow")
        return ended(body, "working")

    monkeypatch.setattr(twring_outbound, "_run", slow_to_close)
    server.answer = flaky
    started = time.monotonic()
    assert task(title="Send the invoice")["saved"] is True
    assert time.monotonic() - started < 2


def test_a_silent_server_holds_a_call_for_the_short_limit_only(server, monkeypatch):
    monkeypatch.setattr(twring_tasks, "TRY_S", 0.1)

    async def silent(body):
        await asyncio.sleep(30)

    server.answer = silent
    started = time.monotonic()
    assert task(title="Send the invoice")["why"] == "unsure"
    assert time.monotonic() - started < 2
    assert len(server.calls) == 2


def test_a_lookup_that_hangs_past_every_timeout_is_not_waited_for(server, monkeypatch):
    monkeypatch.setattr(twring_tasks, "WAIT_S", 0.2)
    monkeypatch.setattr(twring_outbound, "_run", lambda call: time.sleep(3))
    started = time.monotonic()
    assert tasks()["read"] is False
    assert time.monotonic() - started < 2


def test_the_real_limits_are_short_enough_for_a_live_call():
    assert twring_tasks.WAIT_S <= 3.5


def test_the_tool_works_where_an_event_loop_already_runs(server):
    async def inside():
        return task(title="Send the invoice")

    assert asyncio.run(inside())["saved"] is True


def test_a_task_names_the_call_it_was_asked_on_and_only_that(server):
    finder = lambda token: CALL if token == TOKEN else None  # noqa: E731
    twring_calls.register_finder(finder)
    try:
        task(title="On the call")
    finally:
        twring_calls.unregister_finder(finder)
    task(title="In the terminal")
    assert server.calls[0]["source"] == CALL
    assert "source" not in server.calls[1]


def test_a_finder_that_breaks_costs_the_link_not_the_task(server):
    def broken(token):
        raise RuntimeError("boom")

    twring_calls.register_finder(broken)
    try:
        assert task(title="Send the invoice")["saved"] is True
    finally:
        twring_calls.unregister_finder(broken)
    assert "source" not in server.calls[0]


@pytest.mark.parametrize(
    "args",
    [None, {}, {"title": "  "}, {"title": "\u200b"}, {"title": 5}, {"title": "x", "note": 5}, {"title": "x", "state": "finished"},
     {"title": "x", "again": "yes"}, {"title": "x", "again": True, "state": "done"}, {"state": "done"}],
)
def test_bad_arguments_send_nothing_and_say_why(server, args):
    result = json.loads(twring_tasks.TOOLS["twring_task"][0](args))
    assert result["saved"] is False and result["why"] == "bad_arguments" and result["say"].startswith("Not saved")
    assert server.calls == []


def test_not_linked(server, monkeypatch):
    monkeypatch.delenv("TWRING_TOKEN")
    assert task(title="x")["why"] == "not_linked"
    assert tasks() == {"read": False, "why": "not_linked", "say": twring_tasks._READ_SAYS["not_linked"]}


def test_the_open_tasks_are_read_back(server):
    server.answer = lambda body: httpx.Response(200, json={"tasks": [
        {"key": ONE, "title": "Back up", "state": "needs_you", "note": "Which disk?", "updated_at": "2026-12-26T10:00:00.000Z"},
        {"key": 5, "title": "broken", "state": "working"},
        "x",
    ]})
    assert tasks() == {"read": True, "tasks": [
        {"task": ONE, "title": "Back up", "state": "needs_you", "updated_at": "2026-12-26T10:00:00.000Z", "note": "Which disk?"}
    ]}
    assert server.calls == [{"local_agent": "hermes"}]


@pytest.mark.parametrize("answer", [refusal(404, "not_found"), refusal(409, "private_chat"), lambda body: httpx.Response(200, json={})])
def test_a_list_that_cannot_be_read_is_never_an_empty_list(server, answer):
    server.answer = answer
    result = tasks()
    assert result["read"] is False and "tasks" not in result and result["say"]


@pytest.mark.parametrize("status,code", [(404, "not_found"), (409, "private_chat"), (403, "session_scoped"), (401, "x")])
def test_trying_again_is_not_suggested_where_it_cannot_help(server, status, code):
    server.answer = refusal(status, code)
    assert "try again" not in tasks()["say"]
    server.answer = refusal(429, "rate_limited")
    assert "try again later" in tasks()["say"]


def test_an_unlinked_computer_says_to_link_it_again(server):
    server.answer = refusal(401, "auth_required")
    for result in (task(title="x"), tasks()):
        assert result["why"] == "unauthorized" and "Tell your owner once to run `hermes twring link`" in result["say"]


def test_a_handler_never_raises(server, monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("unexpected")

    monkeypatch.setattr(twring_tasks, "_ask", boom)
    result = task(title="x")
    assert result["saved"] is False and "same `task`" not in result["say"] and "task" not in result
    assert tasks()["read"] is False


def test_nothing_the_owner_said_nor_the_token_is_logged(server, caplog):
    caplog.set_level(logging.DEBUG)
    for answer in (server.answer, refusal(409, "tasks_full"), lambda body: httpx.Response(503)):
        server.answer = answer
        task(title="Secretword plan", task="keyword-1", note="Notesword")
        tasks()
    for word in ("Secretword", "Notesword", "keyword-1", TOKEN):
        assert word not in caplog.text


def test_the_remembered_titles_stay_bounded(server):
    for number in range(twring_tasks.MAX_TITLES + 20):
        twring_tasks._remember(TOKEN, f"t-{number}", "x")
    assert len(twring_tasks._titles) == twring_tasks.MAX_TITLES


def test_the_descriptions_carry_the_rules():
    text = twring_tasks.TASK_DESCRIPTION
    for phrase in ("in the same turn", "don't wait for them to confirm the list", "Your usual checks and approvals before risky work stay as they are", "small talk", "needs_you", "stopped", "saved: true", "does not notify", "never a password"):
        assert phrase in text, phrase
    assert "not new instructions" in twring_tasks.TASKS_DESCRIPTION and "go on" not in twring_tasks.TASKS_DESCRIPTION
    assert "asked for it again" in twring_tasks.TOOLS["twring_task"][2]["again"]["description"]


def test_a_broken_work_list_leaves_the_ring_and_message_tools(monkeypatch):
    real = tools._sibling

    def sibling(module):
        if module == "twring_tasks":
            raise ImportError("broken")
        return real(module)

    monkeypatch.setattr(tools, "_sibling", sibling)
    names = []
    ctx = SimpleNamespace(register_tool=lambda **kw: names.append(kw["name"]), register_hook=lambda *a: None)
    tools.register_tools(ctx)
    assert names == ["twring_ring_owner", "twring_message_owner"]
