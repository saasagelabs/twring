"""Files from the owner's Twring chat: what is accepted, how they are named and fetched."""

import dataclasses
import time

import httpx
import pytest

import twring_files
from twring_files import FileRefused, clean_name, fetch_turn_file, not_opened_line, parse_attachments, saved_name

SERVER = "https://api.twring.com"
FILE_ID = "fil_" + "a2b3c4d5e6" * 2
LINK = f"{SERVER}/v1/files/{FILE_ID}?exp=1&sig=secret"


def attachment(**changes):
    return {
        "id": FILE_ID,
        "name": "notes.txt",
        "mime_type": "text/plain",
        "size_bytes": 5,
        "url": LINK,
        "expires_at": "2099-01-01T00:00:00.000Z",
        **changes,
    }


def turn_file(**changes):
    [file], _ = parse_attachments([attachment(**changes)])
    return file


async def fetch(file, handler, **options):
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as c:
        return await fetch_turn_file(c, SERVER, file, **options)


@pytest.mark.parametrize(
    "bad",
    [
        "x",
        attachment(id="../etc"),
        attachment(name=""),
        attachment(name="n" * 121),
        attachment(mime_type="application/x-sh"),
        attachment(mime_type=["text/plain"]),
        attachment(size_bytes=0),
        attachment(size_bytes=True),
        attachment(size_bytes=10 * 1024 * 1024 + 1),
        attachment(url="https://api.twring.com/" + "a" * 2048),
        attachment(url=None),
        attachment(expires_at="soon"),
        attachment(expires_at=None),
    ],
)
def test_a_bad_attachment_entry_is_dropped_and_counted(bad):
    files, count = parse_attachments([attachment(), bad])
    assert [file.name for file in files] == ["notes.txt"]
    assert count == 1


def test_a_turn_without_files_has_none_and_a_sixth_file_is_counted():
    assert parse_attachments(None) == ([], 0)
    assert parse_attachments([]) == ([], 0)
    assert parse_attachments({"id": FILE_ID}) == ([], 1)
    files, count = parse_attachments([attachment()] * 6)
    assert (len(files), count) == (5, 1)


@pytest.mark.parametrize("name", ["../../etc/passwd", "..\\..\\x.txt", "C:\\x.txt", "/etc/x", "..", ".", " ", "a\x00b\n.txt"])
def test_a_name_cannot_leave_the_cache_folder(name):
    clean = clean_name(name)
    assert clean not in {"", ".", ".."}
    assert not set(clean) & set('/\\:\x00\n')


def test_a_long_name_keeps_its_ending_and_fits_a_file_system():
    assert clean_name("n" * 200 + ".pdf") == "n" * 116 + ".pdf"
    wide = clean_name("写" * 116 + ".pdf")
    assert wide.endswith("写.pdf") and len(wide.encode()) <= 200


def test_a_saved_name_always_ends_in_the_files_real_type():
    assert saved_name("Photo.JPEG", "image/jpeg") == "Photo.JPEG"
    assert saved_name("report", "application/pdf") == "report.pdf"
    assert saved_name("run.exe", "text/plain") == "run.exe.txt"


async def test_a_file_is_fetched_with_no_token():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(200, content=b"hello")

    assert await fetch(turn_file(), handler) == b"hello"
    assert str(seen[0].url) == LINK
    assert "authorization" not in seen[0].headers


@pytest.mark.parametrize(
    "url",
    [
        "https://evil.example/v1/files/x",
        "http://api.twring.com/v1/files/x",
        "https://api.twring.com:8443/v1/files/x",
        "https://me:pw@api.twring.com/v1/files/x",
        "https://api.twring.com@evil.example/x",
        "https://api.twring.com.evil.example/x",
        "file:///etc/passwd",
        "/v1/files/x",
        "https://api.twring.com:port/x",
    ],
)
async def test_a_link_on_another_host_is_never_requested(url):
    def handler(request):
        raise AssertionError("must not be requested")

    with pytest.raises(FileRefused):
        await fetch(turn_file(url=url), handler)


async def test_a_redirect_is_refused():
    asked = []

    def handler(request):
        asked.append(request.url.host)
        return httpx.Response(302, headers={"location": "https://evil.example/x"})

    with pytest.raises(FileRefused):
        await fetch(turn_file(), handler)
    assert asked == ["api.twring.com"]


@pytest.mark.parametrize("body", [b"", b"hell", b"hello!", b"hello" * 10])
async def test_a_body_longer_or_shorter_than_declared_is_refused(body):
    with pytest.raises(FileRefused):
        await fetch(turn_file(), lambda request: httpx.Response(200, content=body))


async def test_a_404_after_the_links_time_is_reported_as_expired():
    def gone(request):
        return httpx.Response(404)

    late = dataclasses.replace(turn_file(), expires_at=time.time() - 1)
    with pytest.raises(FileRefused) as caught:
        await fetch(late, gone)
    assert caught.value.code == "expired"
    with pytest.raises(FileRefused) as caught:
        await fetch(turn_file(), gone)
    assert caught.value.code == "failed"
    # A computer whose clock is ahead still opens a link the server accepts.
    assert await fetch(late, lambda request: httpx.Response(200, content=b"hello")) == b"hello"


async def test_an_unreachable_or_slow_server_is_a_refusal_that_never_shows_the_link():
    def down(request):
        raise httpx.ConnectError(f"no route to {request.url}")

    with pytest.raises(FileRefused) as caught:
        await fetch(turn_file(), down)
    assert "sig=" not in str(caught.value) and caught.value.__cause__ is None

    async def slow(request):
        await twring_files.asyncio.sleep(5)

    with pytest.raises(FileRefused):
        await fetch(turn_file(), slow, timeout_s=0.05)


def test_the_line_about_a_missing_file_is_one_plain_line():
    assert not_opened_line("a/b\n].pdf", "failed") == "[Twring: a_b_].pdf could not be opened.]"
    assert not_opened_line("a.pdf", "expired") == (
        "[Twring: a.pdf could not be opened: its link expired. Ask your owner to send it again.]"
    )
