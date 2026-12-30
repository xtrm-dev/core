"""Fingerprint fixture for xt identity test-sign (CORE-3019).

The expected hashes in cli/src/tests/test-sign.test.ts were derived from
this exact LF text: the span of a test function is the whole lines from
its first decorator line (or its def line) through its last body line,
joined with "\\n" and hashed as UTF-8 with sha256.
"""

import pytest


def test_alpha():
    assert 1 + 1 == 2


@pytest.mark.parametrize(
    "value,expected",
    [
        (1, 1),
        (2, 2),
    ],
)
class TestBeta:
    @pytest.mark.parametrize("flag", [True, False])
    async def test_beta(self, flag):
        text = """first line
second line at column zero
"""
        assert flag is True or flag is False
        assert text.startswith("first")

    def test_gamma(self):
        def test_inner_hidden():
            return 42

        assert test_inner_hidden() == 42


@pytest.mark.parametrize("n", [1, 2, 3])
def test_delta(n):
    assert n > 0


def _helper_not_a_test():
    return "helper"
