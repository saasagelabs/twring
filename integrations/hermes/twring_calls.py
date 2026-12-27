"""What a live Twring call or chat can answer, from any thread in this Hermes process.

The phone-approval transport runs on Hermes's approval worker thread; the Twring adapter (gateway
process only) owns the call or typed turn. The adapter registers an asker here when it connects. An
asker returns 'approve' or 'deny' once the owner answered there (silence is 'deny'), or None when it
has no open turn that can show the request, so the transport goes on to the phone card instead.

It registers a waiter too: while a phone card waits for a typed turn, the transport holds that turn
open with it, and tells it when Hermes itself stops waiting for a request.

It registers what its link takes, too: whether a request too long for a phone card may be sent with
its whole text. Only the link learns that, so a process without the adapter never sends one.

It also registers a finder that tells the work-list tool which call or typed message the tool is
running for. A process without the adapter (terminal, cron) has none, so its tasks name no call.
"""

from __future__ import annotations

import logging
import threading
from typing import Callable, Optional, Protocol

logger = logging.getLogger(__name__)

Asker = Callable[[str, str, str, str, float], Optional[str]]

_lock = threading.Lock()
_askers: list[Asker] = []

#: Gets the link token the tool uses; returns the call or message id of the turn the calling thread
#: works for, or None when that is not certain.
Finder = Callable[[str], Optional[str]]
_finders: list[Finder] = []


class Waiter(Protocol):
    """What the adapter does for a request that waits. Called from other threads: never blocks."""

    def hold(self, session_key: str, request_id: str) -> None:
        """The request waits on a phone card: its typed turn says so until `release`."""

    def release(self, request_id: str) -> None:
        """The phone card is settled."""

    def settled(self, request_id: str, by: str, decision: str) -> None:
        """The request ended without this plugin: `by` is 'owner' (answered somewhere else, as
        `decision` says), 'timeout' or 'cancelled' (both a 'deny')."""


_waiters: list[Waiter] = []


def register_asker(fn: Asker) -> None:
    with _lock:
        if fn not in _askers:
            _askers.append(fn)


def unregister_asker(fn: Asker) -> None:
    with _lock:
        if fn in _askers:
            _askers.remove(fn)


def ask_in_call(session_key: str, request_id: str, command: str, description: str, timeout_s: float) -> Optional[str]:
    """'approve' or 'deny' from the live Twring call or typed turn of `session_key`; None when there
    is none, or a typed turn cannot show the whole command."""
    with _lock:
        askers = list(_askers)
    for asker in askers:
        try:
            answer = asker(session_key, request_id, command, description, timeout_s)
        except Exception:
            logger.debug("Twring: asking on the call failed", exc_info=True)
            continue
        if answer in ("approve", "deny"):
            return answer
    return None


def register_waiter(waiter: Waiter) -> None:
    with _lock:
        if waiter not in _waiters:
            _waiters.append(waiter)


def unregister_waiter(waiter: Waiter) -> None:
    with _lock:
        if waiter in _waiters:
            _waiters.remove(waiter)


def _tell_waiters(what: str, *args: str) -> None:
    with _lock:
        waiters = list(_waiters)
    for waiter in waiters:
        try:
            getattr(waiter, what)(*args)
        except Exception:
            logger.debug("Twring: could not tell a waiting turn (%s)", what, exc_info=True)


def hold_turn(session_key: str, request_id: str) -> None:
    """Keeps the typed turn of `session_key` open while request `request_id` waits on a phone card."""
    _tell_waiters("hold", session_key, request_id)


def release_turn(request_id: str) -> None:
    _tell_waiters("release", request_id)


def request_settled(request_id: str, by: str, decision: str = "deny") -> None:
    """Hermes stopped waiting for `request_id` by itself: a card for it on a typed turn closes."""
    _tell_waiters("settled", request_id, by, decision)


#: Per Hermes thread: the (session key, request id) that just got an answer, until its choice is known.
_answered = threading.local()


def note_answered(session_key: str, request_id: str) -> None:
    """Hermes got an answer to `request_id`. It says which request on this thread first, and which
    answer right after, in a hook that names no request (see `note_choice`)."""
    _answered.request = (session_key, request_id)


def note_choice(session_key: str, choice: str) -> None:
    """Hermes's post_approval_response hook, on the same thread: how that request really ended."""
    session, request_id = getattr(_answered, "request", None) or ("", "")
    _answered.request = None
    if not request_id or session != session_key:
        return
    if choice in ("once", "session", "always"):
        request_settled(request_id, "owner", "approve")
    elif choice == "deny":
        request_settled(request_id, "owner")
    else:
        request_settled(request_id, "timeout" if choice == "timeout" else "cancelled")


#: Gets the link token and the session that asks; returns whether a phone card may carry a `detail`.
DetailCheck = Callable[[str, str], bool]
_detail_checks: list[DetailCheck] = []


def register_detail_check(fn: DetailCheck) -> None:
    with _lock:
        if fn not in _detail_checks:
            _detail_checks.append(fn)


def unregister_detail_check(fn: DetailCheck) -> None:
    with _lock:
        if fn in _detail_checks:
            _detail_checks.remove(fn)


def takes_detail(token: str, session_key: str) -> bool:
    """Whether the server linked with `token` said it takes a request's whole text, and `session_key`
    is not on a call now. False when no link in this process knows."""
    with _lock:
        checks = list(_detail_checks)
    for check in checks:
        try:
            if check(token, session_key):
                return True
        except Exception:
            logger.debug("Twring: could not tell what the server takes", exc_info=True)
    return False


def register_finder(fn: Finder) -> None:
    with _lock:
        if fn not in _finders:
            _finders.append(fn)


def unregister_finder(fn: Finder) -> None:
    with _lock:
        if fn in _finders:
            _finders.remove(fn)


def asked_on(token: str) -> Optional[str]:
    """The call or typed message the calling thread works for now, or None. Call it on the thread
    Hermes runs the tool on: the answer follows that thread's context."""
    with _lock:
        finders = list(_finders)
    for finder in finders:
        try:
            found = finder(token)
        except Exception:
            logger.debug("Twring: could not tell what a task was asked on", exc_info=True)
            continue
        if found:
            return found
    return None
