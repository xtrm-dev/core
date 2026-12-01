XTRM default skills are the small universal operating surface shipped to every XTRM agent.

A default skill must be broadly useful for correct XTRM engineering across ordinary projects.
Domain, maintenance, and organization-specific capabilities belong in optional/user packs and
are enabled through `xt skills`.

Current core routers:
- using-xtrm — system doctrine, contract/evidence/minimal-engineering rules
- multiplexing — native-first multi-agent coordination
- planning — work contracts, decomposition, triage and validation planning
- engineering-quality — causal debugging, provenance tracing, review, testing, verification, reduction
- using-specialists — Specialists execution backend (vendored from xtrm-dev/specialists)
- code-graph — structural (ast-grep) and call-graph (CodeGraph) router
- codemode — programmatic tool calling: batch, filter and classify tool work in one JavaScript cell, composing the python kernel
- open-code-review — LLM-free delegation lane over the `ocr` CLI (deterministic file selection and rules; the host agent judges)
- skill-creator — skill authoring/evaluation
- find-skills — governed third-party discovery/import

Keep SKILL.md roots concise. Put phase/domain detail in one-level `references/` and deterministic
mechanics in `scripts/`. Runtime hooks/extensions own deterministic enforcement; skills own judgment
and procedure.
