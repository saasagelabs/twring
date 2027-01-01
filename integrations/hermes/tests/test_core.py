"""The Twring protocol pieces that need no Hermes: frames, reply streaming, approvals, backoff."""

import json

import pytest

from twring_core import (
    AGENT_ID,
    MAX_DELTA_CHARS,
    ReplyStream,
    no_em_dashes,
    TurnState,
    READ_ALL_FIRST,
    approval_choice,
    approval_detail,
    approval_required,
    approval_summary,
    typed_approval_required,
    RESTART_CLOSE_CODES,
    backoff_delays,
    channel_message,
    choice_required,
    command_list,
    connector_hello,
    control_command,
    pairing_revoked,
    parse_frame,
    restart_delay,
    session_ready,
    tool_name,
    tool_status,
)


def test_hello_offers_one_hermes_agent_over_the_relay_protocol():
    hello = connector_hello("0.1.0")
    assert hello == {
        "type": "connector.hello",
        "protocol": "cord-relay/1",
        "agent_protocol": "cord-agent/1",
        "agents": [{"id": AGENT_ID, "label": "Hermes", "kind": "acp"}],
        "version": "0.1.0",
        "features": ["approval_detail", "office_files", "choices", "after_call_jobs"],
        "control_commands": ["stop", "approve", "deny", "status"],
    }


@pytest.mark.parametrize(
    "message, command",
    [
        ({"text": "/stop", "delivery": "control"}, "stop"),
        ({"text": "  /Approve session", "delivery": "control"}, "approve"),
        ({"text": "/stop@twring now", "delivery": "control"}, "stop"),
        ({"text": "/stop"}, None),  # nothing runs: a normal turn
        ({"text": "/stop", "delivery": "later"}, None),
        ({"text": "stop", "delivery": "control"}, None),
        ({"text": "/new", "delivery": "control"}, None),
        ({"text": "", "delivery": "control"}, None),
        ({"delivery": "control"}, None),
    ],
)
def test_only_a_declared_command_sent_as_one_goes_past_the_running_turn(message, command):
    assert control_command(message) == command


def test_session_ready_declares_streaming_activity_cancel_and_approvals():
    ready = session_ready()
    assert ready["type"] == "session.ready"
    assert ready["protocol"] == "cord-agent/1"
    assert ready["capabilities"] == {
        "streaming_text": True,
        "cancel": True,
        "activity": True,
        "tools": False,
        "approvals": True,
    }


def test_session_ready_declares_tools_only_when_asked():
    assert session_ready(tools=True)["capabilities"]["tools"] is True
    assert session_ready()["capabilities"]["tools"] is False


def test_session_ready_says_busy_only_when_it_is():
    assert session_ready(busy=True)["busy"] is True
    assert "busy" not in session_ready()


@pytest.mark.parametrize(
    ("hermes", "twring"),
    [("ok", "success"), (None, "success"), ("error", "error"), ("blocked", "error"),
     ("cancelled", "cancelled"), ("interrupted", "cancelled"), ("something new", "error")],
)
def test_hermes_tool_statuses_map_to_twring_tool_end_statuses(hermes, twring):
    assert tool_status(hermes) == twring


def test_tool_names_fit_twring_limit():
    assert tool_name("x" * 300) == "x" * 128
    assert tool_name("terminal") == "terminal"
    assert tool_name(None) == "tool"


def test_channel_message_wraps_one_agent_frame():
    assert channel_message("ch_1", {"type": "pong", "id": "p1"}) == {
        "type": "channel.message",
        "channel": "ch_1",
        "message": {"type": "pong", "id": "p1"},
    }


class TestTurnState:
    def test_events_carry_the_turn_increasing_seq_and_unique_ids(self):
        turn = TurnState("ch_1", "t1", "call")
        first = turn.event("activity", label="Thinking")
        second = turn.event("activity", label="Searching")
        assert first["turn_id"] == second["turn_id"] == "t1"
        assert (first["seq"], second["seq"]) == (0, 1)
        assert first["event_id"] != second["event_id"]

    def test_text_starts_the_message_once_then_streams_deltas(self):
        turn = TurnState("ch_1", "t1", "call")
        events = turn.text("Hello") + turn.text(" there.")
        assert [e["type"] for e in events] == ["text.start", "text.delta", "text.delta"]
        assert {e["message_id"] for e in events} == {events[0]["message_id"]}
        assert "".join(e["delta"] for e in events if e["type"] == "text.delta") == "Hello there."

    def test_long_text_is_split_under_the_delta_limit(self):
        turn = TurnState("ch_1", "t1", "text")
        deltas = [e for e in turn.text("x" * (MAX_DELTA_CHARS * 2 + 5)) if e["type"] == "text.delta"]
        assert len(deltas) == 3
        assert all(len(e["delta"]) <= MAX_DELTA_CHARS for e in deltas)

    def test_empty_text_sends_nothing(self):
        assert TurnState("ch_1", "t1", "call").text("") == []

    def test_finish_closes_the_message_and_ends_the_turn_once(self):
        turn = TurnState("ch_1", "t1", "call")
        turn.text("Done.")
        events = turn.finish("completed")
        assert [e["type"] for e in events] == ["text.end", "done"]
        assert events[-1]["status"] == "completed"
        assert turn.finish("completed") == []
        assert turn.text("late") == []

    def test_finish_without_text_is_just_done(self):
        assert [e["type"] for e in TurnState("ch_1", "t1", "call").finish("failed")] == ["done"]


D = "\u2014"  # an em dash


class TestNoEmDashes:
    @pytest.mark.parametrize("text, said", [
        (f"It passed {D} all of it", "It passed, all of it"),
        (f"It passed{D}all of it", "It passed, all of it"),
        (f"It passed {D}{D} all", "It passed, all"),
        (f"Done. {D} Next one", "Done. Next one"),
        (f"Pages 10{D}20", "Pages 10-20"),
        (f"{D} one\n{D} two", "- one\n- two"),
        (f"| a | {D} |", "| a | - |"),
        (f"wait {D}\nnext {D}", "wait\nnext"),
        (f"run `a {D} b` now {D} ok", f"run `a {D} b` now, ok"),
        (f"```\nx {D} y\n```\nso {D} yes", f"```\nx {D} y\n```\nso, yes"),
        (f"a ` b\nc {D} d", "a ` b\nc, d"),
        ("A plain - line, 1\u20132", "A plain - line, 1\u20132"),
    ])
    def test_every_em_dash_outside_code_is_written_another_way(self, text, said):
        assert no_em_dashes(text) == said
        assert no_em_dashes(said) == said

    @pytest.mark.parametrize("text", [
        f"It passed {D} all of it. {D} Next{D}one {D}\n{D} item `x {D} y` {D} end {D}",
        f"```\na {D} b\n``` {D} 10{D}20 {D}{D} (see {D} it) | {D} | \n  {D} last",
    ])
    def test_a_reply_streamed_letter_by_letter_reads_the_same_as_the_whole(self, text):
        stream = ReplyStream()
        said = "".join(stream.draft(1, text[:n]) for n in range(1, len(text) + 1)) + stream.final(text)
        assert said == no_em_dashes(text)

    def test_a_finished_sentence_is_not_held_back(self):
        assert ReplyStream().draft(1, "On it. ") == "On it. "

    def test_a_request_for_the_owners_ok_keeps_the_command_as_it_is(self):
        text = f"May I run: rm a {D} b"
        assert ReplyStream().final(text, exact=True) == text


class TestReplyStream:
    def test_growing_drafts_give_only_the_new_words(self):
        stream = ReplyStream()
        assert stream.draft(1, "Sure") == "Sure"
        assert stream.draft(1, "Sure, I can") == ", I can"
        assert stream.draft(1, "Sure, I can help.") == " help."

    def test_the_final_answer_after_drafts_adds_only_what_is_new(self):
        stream = ReplyStream()
        stream.draft(1, "The build")
        assert stream.final("The build passed.") == " passed."
        assert stream.final("The build passed.") == ""

    def test_a_final_answer_with_no_drafts_is_said_whole(self):
        assert ReplyStream().final("All done.") == "All done."

    def test_a_new_response_after_a_tool_starts_a_new_paragraph(self):
        stream = ReplyStream()
        stream.draft(1, "Let me check.")
        assert stream.draft(2, "It passed.") == "\n\nIt passed."

    def test_a_final_answer_unlike_what_was_sent_is_still_said(self):
        """Live test: a progress note went out first and the real answer was dropped."""
        stream = ReplyStream()
        stream.draft(1, "Updating memory")
        assert stream.final("Yes, I can hear you.") == "\n\nYes, I can hear you."

    def test_a_final_answer_that_only_tidies_the_draft_is_not_repeated(self):
        stream = ReplyStream()
        stream.draft(1, "The build **passed**")
        assert stream.final("The build passed.") == ""

    def test_a_rewritten_draft_is_not_repeated_while_drafting_and_its_answer_is_never_lost(self):
        stream = ReplyStream()
        stream.draft(1, "Hello wrld")
        assert stream.draft(1, "Hello world") == ""
        assert stream.draft(1, "Hello world, again") == ""
        assert stream.final("Hello world, again") == "\n\nHello world, again"

    def test_a_tidied_final_adds_only_its_new_words(self):
        stream = ReplyStream()
        stream.draft(1, "The build **passed**")
        assert stream.final("The build passed. All 40 tests are green.") == ". All 40 tests are green."


class TestApprovals:
    def test_approval_card_names_the_command_within_twring_limits(self):
        turn = TurnState("ch_1", "t1", "call")
        event = approval_required(turn, "req1", "rm -rf build && npm test", "Deletes files")
        assert event["type"] == "approval.required"
        assert event["approval_id"] == "req1"
        assert event["action"] == "run_command"
        assert len(event["title"]) <= 80
        assert event["title"].startswith("Run: rm -rf build")
        assert event["description"] == "Deletes files"

    def test_long_commands_and_reasons_are_cut_to_fit(self):
        turn = TurnState("ch_1", "t1", "call")
        event = approval_required(turn, "req1", "x" * 500, "y" * 500)
        assert len(event["title"]) <= 80 and event["title"].endswith("…")
        assert len(event["description"]) <= 200

    def test_a_calls_card_is_pinned(self):
        event = approval_required(TurnState("ch_1", "t1", "call"), "req1", "rm -rf\n build", "Deletes  files")
        assert json.dumps(event) == (
            '{"type": "approval.required", "event_id": "t1-0", "turn_id": "t1", "seq": 0, "approval_id": "req1", '
            '"action": "run_command", "title": "Run: rm -rf build", "description": "Deletes files"}'
        )

    @pytest.mark.parametrize(
        ("command", "fits"),
        [
            ("x" * 200, True),
            ("x" * 201, False),
            # The server counts UTF-16 units: one character outside the BMP is two.
            ("\U0001f5d1" * 100, True),
            ("x" + "\U0001f5d1" * 100, False),
            ("é" * 200, True),
            ("echo 1\n" * 28 + "ls\n\n", True),
            ("echo 1\n" * 28 + "ls -l\n", False),
            ("", False),
            (" \n", False),
        ],
    )
    def test_a_typed_card_holds_the_whole_command_or_is_not_used(self, command, fits):
        event = typed_approval_required(TurnState("ch_1", "t1", "text"), "req1", command, "", 300)
        assert (event is not None) is fits
        if fits:
            assert event["description"] == command
            assert len(event["description"].encode("utf-16-le")) // 2 <= 200

    def test_a_typed_card_drops_the_reason_before_it_cuts_anything(self):
        turn = TurnState("ch_1", "t1", "text")
        # 7 more between the command and the reason: the blank line and "Why: ".
        assert typed_approval_required(turn, "r", "x" * 190, "y" * 3, 300)["description"] == "x" * 190 + "\n\nWhy: yyy"
        assert typed_approval_required(turn, "r", "x" * 190, "y" * 4, 300)["description"] == "x" * 190

    @pytest.mark.parametrize(("wait", "sent"), [(300, 300), (57.9, 57), (3, 10), (86400, 600)])
    def test_a_typed_card_says_how_long_it_waits(self, wait, sent):
        event = typed_approval_required(TurnState("ch_1", "t1", "text"), "req1", "ls", "", wait)
        assert event["expires_in_s"] == sent and type(event["expires_in_s"]) is int

    @pytest.mark.parametrize("takes", [True, False])
    def test_a_long_request_goes_beside_its_card_only_where_the_app_can_show_it(self, takes):
        turn = TurnState("ch_1", "t1", "text")
        turn.takes_detail = takes
        command = "  rsync -a \u2014 /srv/a\n\n" + "x\t" * 200 + " "
        event = typed_approval_required(turn, "req1", command, "recursive delete", 300)
        if not takes:
            assert event is None and turn.event("done")["seq"] == 0  # and no event number is lost
            return
        assert event["detail"] == command + "\n\nWhy: recursive delete"
        assert (event["title"], event["description"]) == ("Run a command", "recursive delete")
        assert "detail" not in typed_approval_required(turn, "req2", "ls", "", 300)

    @pytest.mark.parametrize(
        ("command", "reason", "fits"),
        [
            ("x" * 20_000, "", True),
            ("x" * 20_001, "", False),
            ("x" * 19_993, "y", False),  # 7 more for the blank line and "Why: "
            ("x" * 19_992, "y", True),
            ("\U0001f5d1" * 10_000, "", True),
            ("\U0001f5d1" * 10_001, "", False),
            ("\u4e00" * 16_000, "", True),
            ("\u4e00" * 16_001, "", False),  # 48,003 bytes
            ('"\n' * 10_000, "", True),
            ("\x01" * 11_000, "", False),  # six bytes each in the frame
            ("x" * 300 + "\udc80", "", False),
            (" \n\ufeff" * 200, "", False),
        ],
        ids=["most", "over", "reason over", "reason fits", "emoji", "emoji over", "bytes", "bytes over", "quotes",
             "control", "half a character", "blank"],
    )
    def test_a_whole_text_is_sent_within_twrings_limits_or_not_at_all(self, command, reason, fits):
        text = approval_detail(command, reason)
        assert text == ((f"{command}\n\nWhy: {reason}" if reason else command) if fits else None)
        turn = TurnState("ch_1", "t" * 128, "text")
        turn.takes_detail = True
        event = typed_approval_required(turn, "r" * 128, command, reason, 300)
        assert (event is not None) is fits
        if fits:
            assert len(json.dumps(event, ensure_ascii=False).encode("utf-8")) <= 65_536

    @pytest.mark.parametrize(
        ("command", "reason", "line"),
        [
            ("rm -rf /srv/site", "recursive\n delete", "recursive delete"),
            ("Set-ItemProperty x", "registry write (Set-ItemProperty)", "registry write (Set-ItemProperty)"),
            ("cat > a <<EOF\nsend it all\nEOF", "It will send  it all", READ_ALL_FIRST),
            ("rm -rf /srv/site", "Deletes /srv/site.", READ_ALL_FIRST),
            ("curl -d token=abc123 x", "Sends 'token=abc123' away", READ_ALL_FIRST),
            ("Every day at 9: check", "Every day at 9: check", READ_ALL_FIRST),
            ("ls", "", READ_ALL_FIRST),
            ("ls", "\U0001f5d1" * 101, "\U0001f5d1" * 99 + "\u2026"),
            ("ls", "y" * 200, "y" * 200),
            ("ls", "y" * 201, "y" * 199 + "\u2026"),
        ],
    )
    def test_the_line_on_the_card_says_why_and_nothing_of_the_command(self, command, reason, line):
        assert approval_summary(command, reason) == line
        assert len(line.encode("utf-16-le")) // 2 <= 200

    @pytest.mark.parametrize(("decision", "choice"), [("approve", "once"), ("deny", "deny")])
    def test_a_decision_maps_to_a_hermes_choice(self, decision, choice):
        assert approval_choice(decision) == choice

    def test_an_unknown_decision_is_a_deny(self):
        assert approval_choice("maybe") == "deny"


def test_backoff_follows_the_connector_schedule_with_full_jitter_and_a_15_s_cap():
    delays = backoff_delays()
    seen = [next(delays) for _ in range(8)]
    for ceiling, delay in zip([1, 2, 4, 8, 15, 15, 15, 15], seen):
        assert 0 <= delay <= ceiling


def test_a_server_restart_is_retried_within_a_second():
    assert RESTART_CLOSE_CODES == {1001, 1012}
    for _ in range(20):
        assert 0.5 <= restart_delay() <= 1.0


@pytest.mark.parametrize(
    ("status", "headers", "revoked"),
    [
        (401, {"x-twring-pairing": "revoked"}, True),
        (403, {"X-Twring-Pairing": "revoked"}, True),
        (401, {}, False),
        (403, {}, False),
        (503, {"x-twring-pairing": "revoked"}, False),
    ],
)
def test_only_the_gateways_revoke_word_unpairs(status, headers, revoked):
    assert pairing_revoked(status, headers) is revoked


class TestParseFrame:
    def test_a_json_object_is_returned(self):
        assert parse_frame(json.dumps({"type": "connector.ready"})) == {"type": "connector.ready"}

    @pytest.mark.parametrize(
        "raw",
        ["not json", "[1, 2]", '{"no": "type"}', b"\x00\x01", "x" * 80_000],
        ids=["not-json", "array", "no-type", "binary", "oversized"],
    )
    def test_anything_else_is_dropped(self, raw):
        assert parse_frame(raw) is None


def test_an_activity_event_can_carry_its_own_kind():
    """Twring's activity events have a `kind` field; it must not clash with the event's type."""
    turn = TurnState("ch_1", "t1", "call")
    event = turn.event("activity", label="Working…", kind="working")
    assert event["type"] == "activity" and event["kind"] == "working" and event["label"] == "Working…"


def test_a_file_event_counts_as_an_answer():
    turn = TurnState("ch_1", "t1", "text")
    assert not turn.answered
    event = turn.file("a.pdf", "application/pdf", "fil_1")
    assert event == {
        "type": "file", "event_id": "t1-0", "turn_id": "t1", "seq": 0,
        "name": "a.pdf", "mime_type": "application/pdf", "file_id": "fil_1",
    }
    assert turn.answered and turn.files == 1
    assert [e["type"] for e in turn.finish("completed")] == ["done"]


def test_the_plugins_own_words_stand_apart_from_hermess():
    turn = TurnState("ch_1", "t1", "text")
    deltas = [e["delta"] for e in turn.paragraph("A note.") if "delta" in e]
    deltas += [e["delta"] for e in turn.text(turn.reply.final("Hermes speaks.")) if "delta" in e]
    deltas += [e["delta"] for e in turn.paragraph("Another.") if "delta" in e]
    assert "".join(deltas) == "A note.\n\nHermes speaks.\n\nAnother."


def test_a_scheduled_job_is_shown_once_with_its_reason():
    job = "Every day at 9: check the logs\nand mail them"
    assert approval_detail(job, f"{job}\nAsked by a rule") == f"{job}\n\nWhy: Asked by a rule"
    assert approval_detail(job, f"{job}\n") == job
    for end in (" ", "\n", " \n\n"):
        assert approval_detail(job + end, f"{job}{end}\nAsked by a rule") == f"{job}{end}\n\nWhy: Asked by a rule"
    # Only the job itself, on lines of its own, is left out: a reason that starts alike stays whole.
    assert approval_detail("rm", "rm deletes files") == "rm\n\nWhy: rm deletes files"


def choice(choices=("Red", "Blue"), question="Which colour?", expires=90, **more):
    turn = TurnState("ch_1", "t1", "text")
    return choice_required(turn, "abc123", question, list(choices), multiple=more.get("multiple", False), expires_in_s=expires)


def test_a_question_with_fixed_answers_is_a_card():
    assert choice() == {
        "type": "choice.required",
        "event_id": "t1-0",
        "turn_id": "t1",
        "seq": 0,
        "choice_id": "abc123",
        "question": "Which colour?",
        "options": [{"id": "o0", "label": "Red"}, {"id": "o1", "label": "Blue"}],
        "other": True,
        "expires_in_s": 90,
    }
    assert choice(multiple=True)["multiple"] is True
    assert len(choice([str(n) for n in range(10)])["options"]) == 10
    assert [choice(expires=wait)["expires_in_s"] for wait in (10, 3600, 0, -1)] == [10, 1800, 1800, 1800]


@pytest.mark.parametrize(
    "card",
    [
        {"choices": ["One"]},
        {"choices": [str(n) for n in range(11)]},
        {"choices": ["Same", " same "]},
        {"choices": ["Two\nlines", "b"]},
        {"choices": ["", "b"]},
        {"choices": ["\U0001f600" * 41, "b"]},
        {"question": " "},
        {"question": "x" * 501},
        {"expires": 9},
    ],
)
def test_a_question_that_does_not_fit_makes_no_card(card):
    assert choice(**card) is None


class Command:
    def __init__(self, name, description="", cli_only=False):
        self.name, self.description, self.cli_only = name, description, cli_only


OFFERED = ["new", "stop", "status", "help", "model", "resume", "sessions", "retry", "compress", "usage",
           "reasoning", "title", "queue"]
RISKY = ["approvals", "debug", "update", "restart", "rollback", "login", "topup", "yolo", "mute", "save", "reload-mcp"]


def test_only_the_known_safe_commands_of_hermes_are_offered_in_their_order():
    everything = [Command(name) for name in [*RISKY, *reversed(OFFERED)]]
    assert [one["name"] for one in command_list(everything)] == OFFERED
    listed = command_list(
        [Command("title", "Title \u2014 now"), Command("queue", cli_only=True), Command("stop", "\U0001f600" * 80),
         Command(["new"]), object()]
    )
    assert [one["name"] for one in listed] == ["stop", "title"]
    assert "\u2014" not in listed[1]["description"]
    assert len(listed[0]["description"].encode("utf-16-le")) // 2 <= 80
    assert connector_hello("1", listed)["commands"] == listed
    assert "commands" not in connector_hello("1", [])
