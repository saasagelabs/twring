import os
import sys
import tempfile
from pathlib import Path

# Before anything imports Hermes, which reads its home as it loads: no test may see a real ~/.hermes.
_HERMES_HOME = tempfile.TemporaryDirectory(prefix="twring-hermes-", ignore_cleanup_errors=True)
os.environ["HERMES_HOME"] = _HERMES_HOME.name

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _fresh_transport_registry():
    import approval_transport

    approval_transport._registered_for.clear()
    yield
    approval_transport._registered_for.clear()


@pytest.fixture
def allow_paths(monkeypatch):
    """Hermes's path check, replaced: `allow_paths(check)` makes `check(path)` the answer."""
    import types

    def use(check):
        try:
            from gateway.platforms import base
        except ImportError:
            base = types.ModuleType("gateway.platforms.base")
            for name in ("gateway", "gateway.platforms"):
                monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
            monkeypatch.setitem(sys.modules, "gateway.platforms.base", base)
        monkeypatch.setattr(base, "validate_media_delivery_path", check, raising=False)

    return use
