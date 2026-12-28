"""Files between the owner's Twring chat and Hermes: checks, names, downloads, uploads.

A file the owner sends reaches this computer as a signed link that works for a few minutes. The
same rules as Twring's own connector (apps/connector/src/turn-files.ts): only the linked server is
asked, redirects are refused, and a file must be exactly as long as Twring said. A file Hermes
sends is read only when the owner turned that on and Hermes's own path check allows it, uploaded,
then named by its id.
"""

from __future__ import annotations

import asyncio
import datetime
import re
import time
import uuid
from dataclasses import dataclass
from typing import Any

import httpx

try:  # loaded by Hermes as a package
    from .twring_link import AGENT_ID, LinkError, Posted, _error_code, post_chat_message
except ImportError:  # loaded directly (tests)
    from twring_link import AGENT_ID, LinkError, Posted, _error_code, post_chat_message  # type: ignore[no-redef]

#: Twring's limits (packages/contracts/src/files.ts).
MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_FILES = 5
MAX_FILE_NAME_CHARS = 120
MAX_LINK_CHARS = 2048
#: The types Twring carries, each with the file endings that fit it; the first is added when missing.
EXTS_BY_MIME = {
    "image/jpeg": (".jpg", ".jpeg"),
    "image/png": (".png",),
    "image/webp": (".webp",),
    "application/pdf": (".pdf",),
    "text/plain": (".txt",),
    "text/markdown": (".md",),
    "text/csv": (".csv",),
    "application/json": (".json",),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (".docx",),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": (".xlsx",),
}
FILE_TIMEOUT_S = 60.0
#: Most file systems refuse a name over 255 bytes; Hermes adds a prefix of its own.
_MAX_NAME_BYTES = 200

_FILE_ID = re.compile(r"^fil_[a-z2-7]{20}$")
_UNSAFE = re.compile(r'[\\/<>:"|?*%!\x00-\x1f\x7f-\x9f]')
_EXT = re.compile(r"\.[A-Za-z0-9]{1,5}$")


class FileRefused(Exception):
    """A file that did not make it, with a stable `code`: `expired` or `failed` for one the owner
    sent, a key of `_NOT_SENT` or Twring's own code for one Hermes sends. Never carries the link or
    the path. `said` is Twring's own sentence about a file it checked, such as one with macros."""

    def __init__(self, code: str, said: str | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.said = said


@dataclass(frozen=True)
class TurnFile:
    id: str
    name: str
    mime_type: str
    size_bytes: int
    url: str
    #: When the link stops working, in epoch seconds.
    expires_at: float


def parse_attachments(raw: Any) -> tuple[list[TurnFile], int]:
    """The files on a turn that Twring described properly, and how many entries it did not."""
    if raw is None:
        return [], 0
    if not isinstance(raw, list):
        return [], 1
    files = [file for file in map(_turn_file, raw[:MAX_FILES]) if file is not None]
    return files, len(raw) - len(files)


def _turn_file(raw: Any) -> TurnFile | None:
    if not isinstance(raw, dict):
        return None
    file_id, name, mime, size, url = (raw.get(k) for k in ("id", "name", "mime_type", "size_bytes", "url"))
    if not isinstance(file_id, str) or not _FILE_ID.fullmatch(file_id):
        return None
    if not isinstance(name, str) or not 1 <= len(name) <= MAX_FILE_NAME_CHARS:
        return None
    if not isinstance(mime, str) or mime not in EXTS_BY_MIME:
        return None
    if type(size) is not int or not 1 <= size <= MAX_FILE_BYTES:
        return None
    if not isinstance(url, str) or not 1 <= len(url) <= MAX_LINK_CHARS:
        return None
    try:
        expires_at = datetime.datetime.fromisoformat(str(raw.get("expires_at"))).timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return TurnFile(file_id, name, mime, size, url, expires_at)


def clean_name(value: str) -> str:
    """A plain file name: no folders, control characters or characters Windows refuses. A long name
    loses the end of its stem, never its ending."""
    name = _UNSAFE.sub("_", value).strip()
    found = _EXT.search(name)
    ext = found.group() if found else ""
    stem = name[: len(name) - len(ext)][: MAX_FILE_NAME_CHARS - len(ext)]
    stem = stem.encode("utf-8", "ignore")[: _MAX_NAME_BYTES - len(ext)].decode("utf-8", "ignore")
    # Windows drops trailing dots and spaces, which would change the name on disk.
    return ((stem.rstrip(". ") or "file") + ext).rstrip(". ")


def saved_name(name: str, mime_type: str) -> str:
    """The name to save a file under: cleaned, with an ending that fits its type."""
    clean = clean_name(name)
    exts = EXTS_BY_MIME[mime_type]
    return clean if clean.lower().endswith(exts) else clean_name(clean + exts[0])


def not_opened_line(name: str, code: str) -> str:
    """The line that tells Hermes a file is missing, so it never answers as if it had seen it."""
    why = ": its link expired. Ask your owner to send it again" if code == "expired" else ""
    return f"[Twring: {clean_name(name)} could not be opened{why}.]"


async def fetch_turn_file(
    client: httpx.AsyncClient, server: str, file: TurnFile, *, timeout_s: float = FILE_TIMEOUT_S
) -> bytes:
    """The bytes of one file from the owner's chat, or FileRefused. The link needs no token, so none
    is sent."""
    try:
        link, home = httpx.URL(file.url), httpx.URL(server)
    except httpx.InvalidURL as error:
        raise FileRefused("failed") from error
    same_server = (link.scheme, link.host, link.port) == (home.scheme, home.host, home.port)
    if link.scheme not in ("http", "https") or not same_server or link.userinfo:
        raise FileRefused("failed")
    try:
        return await asyncio.wait_for(_read_exactly(client, link, file, timeout_s), timeout_s)
    except (httpx.HTTPError, httpx.StreamError, asyncio.TimeoutError):
        # Without the cause: httpx puts the link, which opens the file, in its errors.
        raise FileRefused("failed") from None


async def _read_exactly(client: httpx.AsyncClient, link: httpx.URL, file: TurnFile, timeout_s: float) -> bytes:
    data = bytearray()
    async with client.stream(
        "GET", link, headers={"accept-encoding": "identity"}, follow_redirects=False, timeout=timeout_s
    ) as response:
        if response.status_code == 404 and time.time() >= file.expires_at:
            # Twring answers 404 for any miss; only one after the link's time is an expired link.
            raise FileRefused("expired")
        if response.status_code != 200:
            raise FileRefused("failed")
        async for chunk in response.aiter_bytes():
            data += chunk
            if len(data) > file.size_bytes:
                raise FileRefused("failed")
    if len(data) != file.size_bytes:
        raise FileRefused("failed")
    return bytes(data)


#: Why a file of Hermes's was not sent, in the owner's words. Twring's own codes are among the keys.
_NOT_SENT = {
    "unsupported_file_type": "Twring can send photos, PDFs, Word, Excel and text files only",
    "file_too_large": "it is larger than 10 MB",
    "empty_file": "it is empty",
    "not_allowed": "it was not found, or Hermes does not allow it to be sent",
    "storage_full": "your file space in Twring is full",
    "files_daily_limit": "today's limit for files is reached",
    "rate_limited": "too many files were sent at once. Try again in a minute",
}


#: Said instead of sending while the owner has files off. No name: that is the computer's too.
FILES_OFF_LINE = (
    "I did not send a file: sending files from this computer is off. To turn it on, run "
    "`hermes twring files on` on the computer Hermes runs on."
)


@dataclass(frozen=True)
class SentFile:
    """A file of Hermes's that Twring holds, not yet in the chat."""

    id: str
    name: str
    mime_type: str


def not_sent_line(name: str, code: str, said: str | None = None) -> str:
    """Tells the owner a file is missing, by its name only: a path says too much about the computer."""
    shown = clean_name(re.split(r"[\\/]", name)[-1])
    if said:
        return f"I could not send {shown}. {said}"
    return f"I could not send {shown}: {_NOT_SENT.get(code, 'it did not reach Twring')}."


def read_outbound(path: str, name: str | None = None) -> tuple[str, str, bytes]:
    """The name, type and bytes of a file Hermes wants to send, or FileRefused. Blocks on the disk."""
    try:
        from gateway.platforms.base import validate_media_delivery_path

        allowed = validate_media_delivery_path(path)
    except Exception:  # no check in this Hermes, or it broke: nothing may be read
        allowed = None
    if not allowed:
        raise FileRefused("not_allowed")
    mime = next((m for m, exts in EXTS_BY_MIME.items() if allowed.lower().endswith(exts)), None)
    if mime is None:
        raise FileRefused("unsupported_file_type")
    try:
        with open(allowed, "rb") as file:
            data = file.read(MAX_FILE_BYTES + 1)
    except OSError:
        raise FileRefused("not_allowed") from None
    if not data:
        raise FileRefused("empty_file")
    if len(data) > MAX_FILE_BYTES:
        raise FileRefused("file_too_large")
    return saved_name(name or re.split(r"[\\/]", allowed)[-1], mime), mime, data


def _refusal(response: httpx.Response) -> FileRefused:
    """Twring's answer to a file it did not take. Only a type it checked comes with its sentence:
    which of many reasons it was."""
    code = _error_code(response) or "failed"
    if code != "unsupported_file_type":
        return FileRefused(code)
    said = response.json()["error"].get("message")
    said = " ".join(re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", said).split())[:200] if isinstance(said, str) else ""
    return FileRefused(code, said or None)


async def upload_file(
    client: httpx.AsyncClient,
    server: str,
    token: str,
    *,
    name: str,
    mime_type: str,
    data: bytes,
    client_id: str,
    timeout_s: float = FILE_TIMEOUT_S,
) -> SentFile:
    """Gives Twring one file, or raises FileRefused. Tried twice; the one `client_id` keeps a file
    whose answer was lost from being stored again."""

    async def attempt() -> httpx.Response:
        return await client.post(
            f"{server}/v1/connectors/files",
            params={"local_agent": AGENT_ID, "client_id": client_id, "name": name},
            headers={"authorization": f"Bearer {token}", "content-type": mime_type},
            content=data,
            follow_redirects=False,
            timeout=timeout_s,
        )

    async def twice() -> httpx.Response:
        try:
            response = await attempt()
        except httpx.HTTPError:
            return await attempt()
        # A full storage is a 507: asking again changes nothing.
        return await attempt() if response.status_code >= 500 and response.status_code != 507 else response

    try:
        response = await asyncio.wait_for(twice(), timeout_s)
    except (httpx.HTTPError, asyncio.TimeoutError):
        raise FileRefused("failed") from None
    if response.status_code not in (200, 201):
        raise _refusal(response)
    try:
        file_id = response.json()["file"]["id"]
    except (ValueError, KeyError, TypeError):
        file_id = None
    if not isinstance(file_id, str) or not _FILE_ID.fullmatch(file_id):
        raise FileRefused("failed")
    return SentFile(file_id, name, mime_type)


async def upload_files(
    client: httpx.AsyncClient,
    server: str,
    token: str,
    paths: list[str],
    *,
    allowed: bool,
    delivery: uuid.UUID,
    name: str | None = None,
    total_s: float = float("inf"),
) -> tuple[list[SentFile], list[str]]:
    """Uploads each file Hermes sends, in order; returns those Twring holds and a line for the owner
    about each one it does not. `total_s` bounds them all together. Unless `allowed` (the owner's
    choice, `files_allowed`) no file is looked at or named, and one line says so."""
    if not allowed:
        return [], [FILES_OFF_LINE]
    clock = asyncio.get_running_loop().time
    give_up = clock() + total_s
    files: list[SentFile] = []
    missing: list[str] = []
    for index, path in enumerate(paths):
        try:
            shown, mime_type, data = await asyncio.to_thread(read_outbound, path, name)
            files.append(
                await upload_file(
                    client, server, token, name=shown, mime_type=mime_type, data=data,
                    client_id=str(uuid.uuid5(delivery, str(index))),
                    timeout_s=max(0.0, min(FILE_TIMEOUT_S, give_up - clock())),
                )
            )
        except Exception as error:  # one bad file never costs the owner the others
            missing.append(not_sent_line(name or path, getattr(error, "code", "failed"), getattr(error, "said", None)))
    return files, missing


async def post_files(
    client: httpx.AsyncClient, server: str, token: str, text: str, files: list[SentFile], *, delivery: uuid.UUID,
    urgency: str | None = None,
) -> tuple[Posted, list[SentFile]]:
    """Posts uploaded files to the chat, five to a message, `text` with the first; returns that
    message and the files a later one could not carry. Only the first has the `urgency`. Raises LinkError when the first fails, with
    nothing posted."""
    first: Posted | None = None
    lost: list[SentFile] = []
    for start in range(0, len(files), MAX_FILES):
        group = files[start : start + MAX_FILES]
        try:
            posted = await _post_twice(
                client, server, token, "" if start else text,
                file_ids=[file.id for file in group],
                idempotency_key=f"{delivery.hex}-{start // MAX_FILES}",
                **({"urgency": urgency} if urgency is not None and not start else {}),
            )
        except LinkError:
            if first is None:
                raise
            lost += group
            continue
        first = first or posted
    assert first is not None, "post_files needs a file"
    return first, lost


async def _post_twice(*args: Any, **kwargs: Any) -> Posted:
    """A lost answer is asked for once more; the idempotency key keeps that one message."""
    try:
        return await post_chat_message(*args, **kwargs)
    except LinkError:
        return await post_chat_message(*args, **kwargs)
