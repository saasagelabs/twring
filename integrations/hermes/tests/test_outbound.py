"""Sync Twring calls used by Hermes tools and hooks: message the owner, ring the owner."""

import json
import threading
from types import SimpleNamespace

import httpx
import pytest

import twring_outbound
from twring_files import FILES_OFF_LINE
from twring_outbound import (
    clean_reason, files_allowed, place_ring, ring_owner, run_in_background, send_message, settings, stop_ring,
)

SERVER = "https://api.twring.com"
TOKEN = "cct_" + "a" * 43
UPLOAD = "/v1/connectors/files"
FILE_ID = "fil_" + "a" * 20
INVITE = "inv_" + "a2" * 13


@pytest.fixture
def fake(monkeypatch):
    """A fake Twring server behind httpx.MockTransport; records every request in order."""
    state = SimpleNamespace(calls=[], urgencies=[], ring=lambda: httpx.Response(201, json={"invite_id": INVITE}),
                            stop=lambda: httpx.Response(200, json={"status": "cancelled"}),
                            message=lambda: httpx.Response(201, json={"delivery": "push"}),
                            upload=lambda: httpx.Response(201, json={"file": {"id": FILE_ID}}))

    def handler(request):
        if request.method == "DELETE":
            state.calls.append({"path": request.url.path, "auth": request.headers.get("authorization")})
            return state.stop()
        state.calls.append(
            {
                "path": request.url.path,
                "body": json.loads(request.content) if request.url.path != UPLOAD else request.content,
                "auth": request.headers.get("authorization"),
            }
        )
        if request.url.path == UPLOAD:
            return state.upload()
        if request.url.path == "/v1/connectors/messages":
            state.urgencies.append(request.headers.get("twring-urgency"))
        return state.ring() if request.url.path == "/v1/connectors/ring" else state.message()

    monkeypatch.setattr(
        twring_outbound,
        "_client",
        lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=False),
    )
    monkeypatch.setenv("TWRING_TOKEN", TOKEN)
    monkeypatch.delenv("TWRING_SERVER", raising=False)
    return state


def refused(code, status=409):
    return lambda: httpx.Response(status, json={"error": {"code": code, "message": "No.", "request_id": "r"}})


class TestSettings:
    def test_not_linked_without_a_token(self, monkeypatch):
        monkeypatch.delenv("TWRING_TOKEN", raising=False)
        assert settings() is None

    def test_default_server_when_none_is_set(self, fake):
        assert settings() == (SERVER, TOKEN)

    def test_own_server_is_used_without_a_trailing_slash(self, fake, monkeypatch):
        monkeypatch.setenv("TWRING_SERVER", "https://twring.example.com/")
        assert settings() == ("https://twring.example.com", TOKEN)

    def test_a_plain_http_server_counts_as_not_linked(self, fake, monkeypatch):
        monkeypatch.setenv("TWRING_SERVER", "http://twring.example.com")
        assert settings() is None


class TestCleanReason:
    def test_markdown_and_links_are_stripped(self):
        assert clean_reason("**Build** failed, see [the log](https://x.io/1) at https://x.io/2 `now`") == (
            "Build failed, see the log at now"
        )

    def test_cut_to_140_characters(self):
        assert len(clean_reason("word " * 100)) <= 140


def test_send_message_posts_to_the_hermes_chat_with_the_token_in_a_header(fake):
    assert send_message("Backup finished.") == {"delivered": "chat", "push": "push"}
    assert fake.calls == [
        {
            "path": "/v1/connectors/messages",
            "body": {"local_agent": "hermes", "text": "Backup finished.", "origin": "agent"},
            "auth": f"Bearer {TOKEN}",
        }
    ]


def test_send_message_says_why_no_notification_was_needed(fake):
    fake.message = lambda: httpx.Response(201, json={"message_id": "m", "delivery": "none", "delivery_why": "on_call"})
    assert send_message("Done.") == {"delivered": "chat", "push": "none", "why": "on_call"}
    fake.message = lambda: httpx.Response(201, json={"message_id": "m", "delivery": "none"})
    assert send_message("Done.") == {"delivered": "chat", "push": "none"}


def test_an_urgency_goes_in_a_header_and_the_answer_says_what_the_phone_does(fake):
    fake.message = lambda: httpx.Response(201, json={"message_id": "m", "delivery": "push", "ring": "later"})
    assert send_message("Look soon.", urgency="soon") == {"delivered": "chat", "push": "push", "ring": "later"}
    assert fake.urgencies == ["soon"]
    assert "urgency" not in fake.calls[0]["body"]


def test_an_older_server_takes_an_urgent_message_as_a_plain_one(fake):
    assert send_message("Look now.", urgency="urgent") == {"delivered": "chat", "push": "push"}
    assert send_message("Hi.") == {"delivered": "chat", "push": "push"}
    assert fake.urgencies == ["urgent", None]


def test_send_message_without_a_link_sends_nothing(fake, monkeypatch):
    monkeypatch.delenv("TWRING_TOKEN")
    assert send_message("hi") == {"delivered": "none", "why": "not_linked"}
    assert fake.calls == []


def test_an_empty_message_is_not_sent(fake):
    assert send_message("   ") == {"delivered": "none", "why": "empty"}
    assert fake.calls == []


def test_send_message_reports_twrings_refusal_code(fake):
    fake.message = refused("agent_not_saved", 404)
    assert send_message("hi") == {"delivered": "none", "why": "agent_not_saved"}


@pytest.fixture
def report(tmp_path, allow_paths, monkeypatch):
    monkeypatch.setenv("TWRING_SEND_FILES", "true")
    allow_paths(lambda path: path)
    path = tmp_path / "report.pdf"
    path.write_bytes(b"%PDF")
    return str(path)


def test_a_message_with_a_file_uploads_then_posts_one_message(fake, report):
    assert send_message("The report.", report) == {"delivered": "chat", "push": "push"}
    assert [c["path"] for c in fake.calls] == [UPLOAD, "/v1/connectors/messages"]
    assert fake.calls[0]["body"] == b"%PDF"
    assert fake.calls[1]["body"] == {
        "local_agent": "hermes", "text": "The report.", "origin": "agent", "file_ids": [FILE_ID],
    }


async def test_a_file_can_be_sent_from_inside_a_running_event_loop(fake, report):
    assert send_message("The report.", report) == {"delivered": "chat", "push": "push"}


def test_a_file_message_carries_its_urgency(fake, report):
    fake.message = lambda: httpx.Response(201, json={"message_id": "m", "delivery": "ring", "ring": "now"})
    assert send_message("The report.", report, "urgent") == {"delivered": "chat", "push": "ring", "ring": "now"}
    assert fake.urgencies == ["urgent"]


def test_a_refused_file_sends_nothing_and_says_why(fake, report):
    fake.upload = refused("storage_full", 507)
    assert send_message("The report.", report) == {
        "delivered": "none", "why": "storage_full",
        "say": "I could not send report.pdf: your file space in Twring is full.",
    }
    assert [c["path"] for c in fake.calls] == [UPLOAD]


@pytest.mark.parametrize("value", [None, "", "false", "0", "off", "maybe"])
def test_until_the_owner_turns_files_on_the_words_go_and_no_file_is_looked_at(fake, report, monkeypatch, value):
    if value is None:  # linked before this setting existed
        monkeypatch.delenv("TWRING_SEND_FILES")
    else:
        monkeypatch.setenv("TWRING_SEND_FILES", value)
    monkeypatch.setattr(twring_outbound, "read_outbound", lambda path: pytest.fail("the file was looked at"))
    assert send_message("The report.", report) == {
        "delivered": "chat", "push": "push", "file": "not_sent", "file_why": "files_off",
    }
    [post] = fake.calls
    assert post["body"] == {"local_agent": "hermes", "text": f"The report.\n\n{FILES_OFF_LINE}", "origin": "agent"}
    assert "report.pdf" not in str(post)
    assert send_message("Only words.") == {"delivered": "chat", "push": "push"}


class TestFilesAllowed:
    """The owner's choice as Hermes keeps it, per profile."""

    @pytest.fixture
    def hermes_env(self, monkeypatch):
        import sys
        import types

        config = types.ModuleType("hermes_cli.config")
        for name, module in (("hermes_cli", types.ModuleType("hermes_cli")), ("hermes_cli.config", config)):
            monkeypatch.setitem(sys.modules, name, module)
        return config

    def test_the_profiles_answer_beats_the_process_env(self, hermes_env, monkeypatch):
        monkeypatch.setenv("TWRING_SEND_FILES", "true")
        hermes_env.get_env_value_prefer_dotenv = lambda name: {"TWRING_SEND_FILES": "false"}[name]
        assert files_allowed() is False

    def test_an_answer_that_cannot_be_read_is_no(self, hermes_env, monkeypatch):
        monkeypatch.setenv("TWRING_SEND_FILES", "true")

        def broken(name):
            raise RuntimeError("no profile scope")

        hermes_env.get_env_value_prefer_dotenv = broken
        assert files_allowed() is False


def test_without_hermes_path_check_no_file_is_sent(fake, tmp_path, monkeypatch):
    import sys

    monkeypatch.setenv("TWRING_SEND_FILES", "true")
    monkeypatch.setitem(sys.modules, "gateway.platforms.base", None)
    path = tmp_path / "a.txt"
    path.write_text("x")
    result = send_message("Here", str(path))
    assert (result["delivered"], result["why"]) == ("none", "not_allowed")
    assert str(tmp_path) not in result["say"] and fake.calls == []


def test_ring_posts_details_to_the_chat_first_then_rings_with_the_clean_reason(fake):
    result = ring_owner("**Deploy** blocked: https://x.io", details="The deploy needs your OK to drop table users.")
    assert result == {"delivered": "ring"}
    assert [c["path"] for c in fake.calls] == ["/v1/connectors/messages", "/v1/connectors/ring"]
    assert fake.calls[0]["body"]["text"] == "The deploy needs your OK to drop table users."
    assert fake.calls[1]["body"] == {"local_agent": "hermes", "reason": "Deploy blocked:"}


def test_ring_without_details_puts_the_reason_in_the_chat(fake):
    ring_owner("Build failed")
    assert fake.calls[0]["body"]["text"] == "Build failed"


def test_a_refused_ring_says_the_news_is_in_the_chat(fake):
    fake.ring = refused("owner_unavailable")
    assert ring_owner("Build failed") == {"delivered": "chat", "ring": "refused", "why": "owner_unavailable"}


def held(**extra):
    error = {"code": "owner_busy", "message": "On another call.", "request_id": "r", **extra}
    return lambda: httpx.Response(409, json={"error": error})


def test_a_ring_during_another_call_is_waiting_and_promises_nothing(fake):
    fake.ring = held(held_invite_id=INVITE)
    result = ring_owner("Build failed")
    say = result.pop("say")
    assert result == {"delivered": "chat", "ring": "waiting"}
    assert "in their Twring chat" in say and "will try to ring them once when that call ends" in say
    assert "if it cannot, they see a missed call" in say and "Do not ring again" in say
    assert INVITE not in say


@pytest.mark.parametrize("extra", [{}, {"held_invite_id": "inv_1"}, {"held_invite_id": None}])
def test_a_busy_owner_without_a_waiting_ring_is_refused_as_before(fake, extra):
    fake.ring = held(**extra)
    assert ring_owner("Build failed") == {"delivered": "chat", "ring": "refused", "why": "owner_busy"}


def test_place_ring_gives_the_id_of_a_ringing_and_of_a_waiting_ring(fake):
    assert place_ring("Build failed") == ({"delivered": "ring"}, INVITE)
    fake.ring = held(held_invite_id=INVITE)
    result, invite_id = place_ring("Build failed")
    assert (result["ring"], invite_id) == ("waiting", INVITE)
    fake.ring = refused("owner_unavailable")
    assert place_ring("Build failed")[1] is None


def test_stop_ring_cancels_it_with_the_token_in_a_header(fake):
    assert stop_ring(INVITE) is True
    assert fake.calls == [{"path": f"/v1/connectors/ring/{INVITE}", "auth": f"Bearer {TOKEN}"}]


def test_stop_ring_is_tried_twice_never_raises_and_logs_no_secret(fake, caplog):
    caplog.set_level("DEBUG")
    fake.stop = lambda: httpx.Response(500, text="boom")
    assert stop_ring(INVITE) is False
    assert len(fake.calls) == 2
    assert TOKEN not in caplog.text


def test_stop_ring_without_a_link_calls_nothing(fake, monkeypatch):
    monkeypatch.delenv("TWRING_TOKEN")
    assert stop_ring(INVITE) is False
    assert fake.calls == []


def test_a_failed_chat_post_does_not_ring(fake):
    fake.message = lambda: httpx.Response(500, text="boom")
    assert ring_owner("Build failed") == {"delivered": "none", "why": "failed"}
    assert [c["path"] for c in fake.calls] == ["/v1/connectors/messages"]


def test_an_unreachable_server_never_raises(fake, monkeypatch):
    def down(request):
        raise httpx.ConnectError("down", request=request)

    monkeypatch.setattr(
        twring_outbound, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(down))
    )
    assert ring_owner("Build failed") == {"delivered": "none", "why": "failed"}


async def test_works_when_called_from_inside_a_running_event_loop(fake):
    assert send_message("from a loop") == {"delivered": "chat", "push": "push"}


def test_run_in_background_uses_a_daemon_thread_and_swallows_errors():
    done = threading.Event()

    def boom():
        done.set()
        raise RuntimeError("never reaches Hermes")

    thread = run_in_background(boom)
    assert thread.daemon is True
    assert done.wait(2)
    thread.join(2)
    assert not thread.is_alive()


class TestProfileScope:
    """Inside Hermes the token comes only from the active profile's scope (review on hermes-agent#161119)."""

    @pytest.fixture
    def hermes_shared(self, monkeypatch):
        import sys
        import types

        shared = types.ModuleType("gateway.platforms._shared")
        for name in ("gateway", "gateway.platforms"):
            monkeypatch.setitem(sys.modules, name, sys.modules.get(name) or types.ModuleType(name))
        monkeypatch.setitem(sys.modules, "gateway.platforms._shared", shared)
        # Another profile's values sit in the shared process env.
        monkeypatch.setenv("TWRING_TOKEN", "cct_" + "z" * 43)
        monkeypatch.delenv("TWRING_SERVER", raising=False)
        return shared

    def test_the_scoped_value_wins_over_the_process_env(self, hermes_shared):
        hermes_shared.get_scoped_secret = lambda name, default=None: {"TWRING_TOKEN": TOKEN}.get(name, default)
        assert settings() == (SERVER, TOKEN)

    def test_a_scoped_miss_is_not_linked_even_with_a_token_in_the_env(self, hermes_shared):
        hermes_shared.get_scoped_secret = lambda name, default=None: default
        assert settings() is None

    def test_a_failing_scoped_read_is_not_linked_and_never_borrows_the_env(self, hermes_shared):
        def boom(name, default=None):
            raise RuntimeError("no profile scope")

        hermes_shared.get_scoped_secret = boom
        assert settings() is None

    def test_a_failing_scoped_read_sends_nothing(self, fake, hermes_shared):
        def boom(name, default=None):
            raise RuntimeError("no profile scope")

        hermes_shared.get_scoped_secret = boom
        send_message("hello")
        ring_owner("hello")
        assert fake.calls == []
