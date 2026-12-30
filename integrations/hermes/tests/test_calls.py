"""Asking the owner on a live Twring call from Hermes's approval worker thread."""

import importlib.util
import threading

import pytest

import twring_calls


@pytest.fixture(autouse=True)
def no_askers():
    yield
    for fn in list(twring_calls._askers):
        twring_calls.unregister_asker(fn)


def test_with_no_live_call_nobody_is_asked():
    assert twring_calls.ask_in_call("agent:main:twring:dm:owner", "r1", "ls", "", 5) is None


def test_the_first_asker_with_a_live_call_answers():
    seen = []

    def no_call(*args):
        seen.append(("no_call", args))
        return None

    def on_call(session_key, request_id, command, description, timeout_s):
        seen.append(("on_call", (session_key, request_id, command, description, timeout_s)))
        return "approve"

    twring_calls.register_asker(no_call)
    twring_calls.register_asker(on_call)
    assert twring_calls.ask_in_call("sk", "r1", "rm -rf build", "Deletes", 7.5) == "approve"
    assert seen[1] == ("on_call", ("sk", "r1", "rm -rf build", "Deletes", 7.5))


def copy_as(name):
    """The module loaded once more under `name`."""
    spec = importlib.util.spec_from_file_location(name, twring_calls.__file__)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_a_plugin_hermes_loaded_again_still_finds_the_link_of_the_first_copy():
    first, again = copy_as("hermes_plugins.twring.twring_calls"), copy_as("hermes_plugins.twring.twring_calls")
    other_profile = copy_as("hermes_plugins.twring__home_1.twring_calls")
    asker = lambda *args: "approve"  # noqa: E731
    first.register_asker(asker)
    try:
        assert again.ask_in_call("agent:main:twring:dm:owner", "r1", "ls", "", 5) == "approve"
        assert other_profile.ask_in_call("agent:main:twring:dm:owner", "r1", "ls", "", 5) is None
    finally:
        again.unregister_asker(asker)
    assert first._askers == []


def test_with_no_link_in_this_process_the_log_says_so_for_a_twring_chat_only(caplog):
    caplog.set_level("INFO")
    twring_calls.ask_in_call("agent:main:telegram:dm:42", "r1", "SECRET", "", 5)
    assert caplog.text == ""
    twring_calls.ask_in_call("agent:main:twring:dm:owner", "r1", "SECRET", "", 5)
    assert "no Twring link in this process" in caplog.text and "SECRET" not in caplog.text


def test_a_broken_asker_is_skipped_and_never_approves():
    def broken(*args):
        raise RuntimeError("boom")

    twring_calls.register_asker(broken)
    assert twring_calls.ask_in_call("sk", "r1", "ls", "", 5) is None


def test_an_unexpected_answer_is_not_an_approval():
    twring_calls.register_asker(lambda *args: "yes please")
    assert twring_calls.ask_in_call("sk", "r1", "ls", "", 5) is None


def test_registering_twice_asks_once_and_unregister_removes():
    calls = []

    def asker(*args):
        calls.append(args)
        return None

    twring_calls.register_asker(asker)
    twring_calls.register_asker(asker)
    twring_calls.ask_in_call("sk", "r1", "ls", "", 5)
    assert len(calls) == 1
    twring_calls.unregister_asker(asker)
    twring_calls.ask_in_call("sk", "r1", "ls", "", 5)
    assert len(calls) == 1


def test_waiting_turns_are_told_and_a_broken_one_stops_nobody():
    told = []

    class Broken:
        def hold(self, *args):
            raise RuntimeError("boom")

        release = settled = hold

    class Told:
        def hold(self, *args):
            told.append(("hold", *args))

        def release(self, *args):
            told.append(("release", *args))

        def settled(self, *args):
            told.append(("settled", *args))

    waiters = [Broken(), Told()]
    for waiter in (*waiters, waiters[1]):
        twring_calls.register_waiter(waiter)
    twring_calls.hold_turn("sk", "r1")
    twring_calls.release_turn("r1")
    twring_calls.request_settled("r1", "timeout")
    for waiter in waiters:
        twring_calls.unregister_waiter(waiter)
    twring_calls.hold_turn("sk", "r2")
    assert told == [("hold", "sk", "r1"), ("release", "r1"), ("settled", "r1", "timeout", "deny")]


@pytest.fixture
def settled():
    told = []

    class Waiter:
        def settled(self, *args):
            told.append(args)

    waiter = Waiter()
    twring_calls.register_waiter(waiter)
    twring_calls._answered.request = None
    yield told
    twring_calls.unregister_waiter(waiter)


@pytest.mark.parametrize(
    "choice, by, decision",
    [
        ("once", "owner", "approve"),
        ("session", "owner", "approve"),
        ("always", "owner", "approve"),
        ("deny", "owner", "deny"),
        ("timeout", "timeout", "deny"),
        ("cancelled", "cancelled", "deny"),
        ("something new", "cancelled", "deny"),
    ],
)
def test_an_answer_given_somewhere_else_is_told_as_it_was(settled, choice, by, decision):
    twring_calls.note_answered("sk", "r1")
    twring_calls.note_choice("sk", choice)
    twring_calls.note_choice("sk", "once")  # one choice for one request
    assert settled == [("r1", by, decision)]


def test_a_choice_is_never_put_on_another_request(settled):
    twring_calls.note_choice("sk", "once")
    twring_calls.note_answered("sk", "r1")
    twring_calls.note_choice("other", "once")  # another session
    twring_calls.note_choice("sk", "once")
    twring_calls.note_answered("sk", "r2")
    thread = threading.Thread(target=twring_calls.note_choice, args=("sk", "once"))  # another agent
    thread.start()
    thread.join()
    assert settled == []
    twring_calls.note_choice("sk", "deny")
    assert settled == [("r2", "owner", "deny")]
