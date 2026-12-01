"""Regression coverage for the graph-availability reason -> status mapping.

The defect this pins: `is_gitnexus_available()` reports a missing binary as
reason "absent", but the drift item mapped only the operator-disabled reason, so
a host without the binary reported `cli_error` — a real-failure label. The
mapping is now a pure function so it can be tested without a registry, a git
tree, or a graph index.
"""
import pytest

from drift_detector import (
    REASON_ABSENT,
    REASON_DISABLED,
    STATUS_ABSENT,
    STATUS_CLI_ERROR,
    STATUS_DISABLED,
    STATUS_NO_REF,
    STATUS_OK,
    graph_status_for,
)


def test_missing_binary_is_absent_not_a_cli_failure():
    assert graph_status_for(REASON_ABSENT, "a" * 40) == STATUS_ABSENT


def test_operator_disable_stays_distinct_from_a_missing_binary():
    assert graph_status_for(REASON_DISABLED, "a" * 40) == STATUS_DISABLED
    assert graph_status_for(REASON_DISABLED, "a" * 40) != graph_status_for(REASON_ABSENT, "a" * 40)


def test_no_ref_is_reported_as_no_ref_when_the_graph_is_available():
    assert graph_status_for("ok", None) == STATUS_NO_REF
    assert graph_status_for("ok", "") == STATUS_NO_REF


def test_a_real_cli_failure_is_still_a_cli_error():
    assert graph_status_for("cli_error", "a" * 40) == STATUS_CLI_ERROR
    assert graph_status_for("boom: segfault", "a" * 40) == STATUS_CLI_ERROR


@pytest.mark.parametrize("reason", [REASON_ABSENT, REASON_DISABLED, "cli_error", "ok", "boom"])
def test_every_reason_maps_to_a_documented_failure_status(reason):
    # `ok` never reaches this mapper: success takes the enrichment path. Every reason
    # that does reach it must land on a documented label, never on an empty one.
    status = graph_status_for(reason, "a" * 40)
    assert status in {STATUS_DISABLED, STATUS_ABSENT, STATUS_NO_REF, STATUS_CLI_ERROR}
    assert status != STATUS_OK


def test_call_site_stamps_the_item_through_the_helper():
    """The wiring, not just the mapping: a re-inlined ternary at the call site failed
    this test when the mapping lived in `scan_drift` (mutation B from the #1023 review)."""
    from drift_detector import apply_graph_availability

    item = {"file_path": "svc/a.py", "last_sync_ref": "a" * 40}
    apply_graph_availability(item, REASON_ABSENT)
    assert item["gitnexus_status"] == STATUS_ABSENT
    assert item["tier_source"] == "mtime"
    assert item["tier"] == "unknown"


def test_call_site_keeps_a_cli_failure_distinct():
    from drift_detector import apply_graph_availability

    item = {"file_path": "svc/a.py", "last_sync_ref": "a" * 40}
    apply_graph_availability(item, "cli_error")
    assert item["gitnexus_status"] == STATUS_CLI_ERROR
