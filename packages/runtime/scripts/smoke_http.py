"""Bounded binary reads used by the owned runtime smoke checks."""

import json
import time
import urllib.error
import urllib.request


def read_binary(request, limit, *, preview=False):
    for attempt in range(4 if preview else 1):
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                assert response.headers.get("Cache-Control") == "no-store"
                content = response.read(limit + 1)
        except urllib.error.HTTPError as error:
            with error:
                body = error.read(1000).decode(errors="replace")
            try:
                detail = json.loads(body)
            except ValueError:
                detail = None
            # The API bounds previews to 350 ms; a cold CI browser may miss one frame.
            if (
                preview
                and attempt < 3
                and error.code == 409
                and isinstance(detail, dict)
                and detail.get("error") == "Page preview timed out"
            ):
                time.sleep(1)
                continue
            raise AssertionError(f"{request.selector}: HTTP {error.code}: {body}") from error
        assert 0 < len(content) <= limit
        return content
