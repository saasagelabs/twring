"""What a live Twring call or chat can answer, from any thread in this Hermes process.

The phone-approval transport runs on Hermes's approval worker thread; the Twring adapter (gateway
process only) owns the call. The adapter registers an asker here when it connects. An asker returns
'approve' or 'deny' once the owner answered on the call (silence is 'deny'), or None when it has no
live call for that session, so the transport goes on to the phone card instead.

It also registers a finder that tells the work-list tool which call or typed message the tool is
running for. A process without the adapter (terminal, cron) has none, so its tasks name no call.
"""

from __future__ import annotations

import logging
import threading
from typing import Callable, Optional

logger = logging.getLogger(__name__)

Asker = Callable[[str, str, str, str, float], Optional[str]]

_lock = threading.Lock()
_askers: list[Asker] = []

#: Gets the link token the tool uses; returns the call or message id of the turn the calling thread
#: works for, or None when that is not certain.
Finder = Callable[[str], Optional[str]]
_finders: list[Finder] = []


def register_asker(fn: Asker) -> None:
    with _lock:
        if fn not in _askers:
            _askers.append(fn)


def unregister_asker(fn: Asker) -> None:
    with _lock:
        if fn in _askers:
            _askers.remove(fn)


def ask_in_call(session_key: str, request_id: str, command: str, description: str, timeout_s: float) -> Optional[str]:
    """'approve' or 'deny' from a live Twring call for `session_key`; None when there is none."""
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
