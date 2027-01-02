"""Hermes reaching its owner through Twring, from plain threads: a chat message or a phone ring.

Hermes runs tool handlers and approval hooks on ordinary threads, sometimes while an event loop is
running there, so each call here runs on its own short event loop with a short timeout. The link
token and server address stay inside this module: callers only ever get delivery words and
Twring's refusal codes back, so the model never sees either.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import threading
import uuid
from typing import Any, Awaitable, Callable, Optional

import httpx

try:  # loaded by Hermes as a package
    from .twring_core import DEFAULT_SERVER, PLUGIN_VERSION, no_em_dashes
    from .twring_files import (
        FILE_TIMEOUT_S, FILES_OFF_LINE, FileRefused, not_sent_line, post_files, read_outbound, upload_file,
    )
    from .twring_link import (
        LinkError, cancel_ring, check_server, post_message, post_message_delivery, post_ring,
    )
except ImportError:  # loaded directly (tests)
    from twring_core import DEFAULT_SERVER, PLUGIN_VERSION, no_em_dashes  # type: ignore[no-redef]
    from twring_files import (  # type: ignore[no-redef]
        FILE_TIMEOUT_S, FILES_OFF_LINE, FileRefused, not_sent_line, post_files, read_outbound, upload_file,
    )
    from twring_link import (  # type: ignore[no-redef]
        LinkError, cancel_ring, check_server, post_message, post_message_delivery, post_ring,
    )

logger = logging.getLogger(__name__)

#: Seconds for one Twring HTTP call. Short: a hook or tool must never hold Hermes for long.
HTTP_TIMEOUT_S = 8.0
#: Twring keeps at most 140 characters of a ring reason (it shows on the lock screen).
RING_REASON_MAX = 140
#: What Hermes hears when its ring waits for the owner's call to end. That ring may never come (too
#: old, Do Not Disturb by then, another ring), so nothing here promises it.
WAITING_SAY = (
    "Your owner is on another call, so their phone is not ringing now. Your news is in their Twring "
    "chat. Twring will try to ring them once when that call ends; if it cannot, they see a missed "
    "call. Do not ring again for this."
)
#: The owner's own choice, per Hermes profile: may Hermes send files from this computer? Off when unset.
SEND_FILES = "TWRING_SEND_FILES"
USER_AGENT = f"twring-hermes/{PLUGIN_VERSION}"

_MD_LINK = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_URL = re.compile(r"(?:https?://|www\.)\S+", re.IGNORECASE)
_MD_MARKS = re.compile(r"[*_`#>~|]")


def setting(name: str) -> str:
    """One Twring setting from the active Hermes profile's secret scope. Never logged.

    Only outside Hermes (the import fails: tests, a bare Python) is the process env read. Inside
    Hermes one gateway process serves every profile and its env holds the launch profile's values,
    so a scoped read that fails means "not linked", never another profile's token."""
    try:
        from gateway.platforms._shared import get_scoped_secret
    except ImportError:
        return str(os.environ.get(name) or "").strip()
    try:
        value: Any = get_scoped_secret(name)
    except Exception as error:  # noqa: BLE001: any failure reads as not linked
        logger.warning("twring: %s could not be read from this profile (%s); acting as not linked", name, type(error).__name__)
        return ""
    return str(value or "").strip()


def files_allowed() -> bool:
    """Whether the owner of the active Hermes profile turned on files from Hermes
    (`hermes twring files on`). Asked each time, before any file is looked at. The profile's `.env`
    comes first, so turning it off reaches a gateway that is already running. Anything else than a
    clear yes, a failed read included, is no."""
    try:
        from hermes_cli.config import get_env_value_prefer_dotenv as read
    except ImportError:
        read = setting
    try:
        value = read(SEND_FILES)
    except Exception as error:  # noqa: BLE001: no answer is not a yes
        logger.debug("Twring: %s could not be read from this profile (%s); sending no files", SEND_FILES, type(error).__name__)
        return False
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def settings() -> Optional[tuple[str, str]]:
    """(server, token) when this Hermes is linked to Twring, else None."""
    token = setting("TWRING_TOKEN")
    if not token:
        return None
    try:
        server = check_server(setting("TWRING_SERVER") or DEFAULT_SERVER)
    except LinkError:
        return None
    return server, token


def clean_reason(text: str) -> str:
    """Plain words for a ring: markdown and links removed, spaces collapsed, at most 140 characters."""
    plain = _MD_LINK.sub(r"\1", str(text or ""))
    plain = _URL.sub("", plain)
    plain = _MD_MARKS.sub("", plain)
    plain = no_em_dashes(" ".join(plain.split()))
    return plain[:RING_REASON_MAX].rstrip()


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=HTTP_TIMEOUT_S, follow_redirects=False, headers={"User-Agent": USER_AGENT})


def _run(call: Callable[[httpx.AsyncClient], Awaitable[Any]], *, wait_s: float = HTTP_TIMEOUT_S * 3) -> Any:
    """Runs `call` on a fresh event loop; on a helper thread, for at most `wait_s`, when this thread
    already runs one."""

    async def main() -> Any:
        async with _client() as http:
            return await call(http)

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(main())
    box: dict[str, Any] = {}

    def worker() -> None:
        try:
            box["value"] = asyncio.run(main())
        except BaseException as error:  # handed back to the caller below
            box["error"] = error

    thread = threading.Thread(target=worker, name="twring-outbound-call", daemon=True)
    thread.start()
    thread.join(wait_s)
    if "error" in box:
        raise box["error"]
    if "value" not in box:
        raise LinkError("Twring did not answer in time.")
    return box["value"]


def _why(error: Exception) -> str:
    return getattr(error, "code", None) or "failed"


def send_message(text: str, file: Optional[str] = None, urgency: Optional[str] = None) -> dict[str, Any]:
    """Posts `text`, with the file at the path `file` if given, to the owner's Hermes chat in Twring
    (a push, no ring). Never raises. A file that cannot be sent stops the message too, and `say`
    tells why in plain words: Hermes decides what to do instead. While the owner has files off the
    file is not looked at, the words go with a line saying so, and `file` is `not_sent`.
    `push` `none` with `why` `on_call` or `chat_open` means no notification was needed: the owner is
    on a call with Hermes or reading its chat, and the message is there. With an `urgency`, `ring`
    says what the phone does: `now`, `later` or `no`; an older server says nothing."""
    body = str(text or "").strip()
    if not body:
        return {"delivered": "none", "why": "empty"}
    found = settings()
    if found is None:
        return {"delivered": "none", "why": "not_linked"}
    server, token = found
    extra: dict[str, Any] = {}
    if file is not None and not files_allowed():
        file, body, extra = None, f"{body}\n\n{FILES_OFF_LINE}", {"file": "not_sent", "file_why": "files_off"}
    try:
        if file is None:
            delivery, why, ring = _run(lambda http: post_message_delivery(http, server, token, body, urgency=urgency))
        else:
            delivery, why, ring = _send_with_file(server, token, body, file, urgency)
    except FileRefused as refused:
        return {"delivered": "none", "why": refused.code, "say": not_sent_line(file or "", refused.code, refused.said)}
    except Exception as error:
        logger.debug("Twring: message not delivered (%s)", _why(error))
        return {"delivered": "none", "why": _why(error)}
    if ring is not None:
        extra["ring"] = ring
    if why is not None:
        return {"delivered": "chat", "push": delivery, "why": why, **extra}
    return {"delivered": "chat", "push": delivery, **extra}


def _send_with_file(
    server: str, token: str, text: str, path: str, urgency: Optional[str] = None
) -> tuple[str, Optional[str], Optional[str]]:
    # Read on this thread: Hermes's path check follows the profile this thread runs for.
    name, mime_type, data = read_outbound(path)
    delivery = uuid.uuid4()

    async def upload_then_post(http: httpx.AsyncClient) -> tuple[str, Optional[str], Optional[str]]:
        file = await upload_file(
            http, server, token, name=name, mime_type=mime_type, data=data, client_id=str(delivery)
        )
        posted, _ = await post_files(http, server, token, text, [file], delivery=delivery, urgency=urgency)
        return posted.delivery, posted.why, posted.ring

    return _run(upload_then_post, wait_s=FILE_TIMEOUT_S + HTTP_TIMEOUT_S * 3)


def ring_owner(reason: str, details: Optional[str] = None) -> dict[str, Any]:
    """Posts `details` (or `reason`) to the owner's Hermes chat, then rings with the clean reason.
    A refused ring still leaves the news in the chat; one that comes while the owner is on another
    call waits, and `say` tells Hermes so. Never raises."""
    return place_ring(reason, details)[0]


def place_ring(reason: str, details: Optional[str] = None) -> tuple[dict[str, Any], Optional[str]]:
    """`ring_owner`, also returning the id of the ring that is ringing or waiting, for `stop_ring`."""
    line = clean_reason(reason)
    if not line:
        return {"delivered": "none", "why": "empty"}, None
    found = settings()
    if found is None:
        return {"delivered": "none", "why": "not_linked"}, None
    server, token = found
    chat_text = str(details).strip() if details is not None and str(details).strip() else str(reason).strip()

    async def chat_then_ring(http: httpx.AsyncClient) -> tuple[dict[str, Any], Optional[str]]:
        await post_message(http, server, token, chat_text)
        try:
            return {"delivered": "ring"}, await post_ring(http, server, token, line)
        except LinkError as error:
            if error.held_invite_id is not None:
                return {"delivered": "chat", "ring": "waiting", "say": WAITING_SAY}, error.held_invite_id
            return {"delivered": "chat", "ring": "refused", "why": _why(error)}, None

    try:
        return _run(chat_then_ring)
    except Exception as error:
        logger.debug("Twring: ring not delivered (%s)", _why(error))
        return {"delivered": "none", "why": _why(error)}, None


def stop_ring(invite_id: str) -> bool:
    """Stops a ring placed by `place_ring`, ringing or waiting; tried twice. Never raises."""
    found = settings()
    if found is None:
        return False
    server, token = found

    async def twice(http: httpx.AsyncClient) -> None:
        try:
            await cancel_ring(http, server, token, invite_id)
        except LinkError:
            await cancel_ring(http, server, token, invite_id)

    try:
        _run(twice)
    except Exception as error:
        logger.debug("Twring: ring not stopped (%s)", _why(error))
        return False
    return True


def run_in_background(fn: Callable[[], Any], *, name: str = "twring-outbound") -> threading.Thread:
    """Runs `fn` on a daemon thread so a hook never blocks Hermes; errors are logged, never raised."""

    def guarded() -> None:
        try:
            fn()
        except Exception:
            logger.debug("Twring: background send failed", exc_info=True)

    thread = threading.Thread(target=guarded, name=name, daemon=True)
    thread.start()
    return thread
