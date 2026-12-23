# Native AGY capability fixtures

These fixtures freeze the R1 behavioral contract and its R3 model-isolation
extension for Seam's primary, native `agy` adapter. They do not describe the
separately named optional `agy-package` adapter.

`provenance.json` is authoritative for the evidence level and runtime stamps.
The trace field names and cumulative planner updates are a sanitized replay of
the observed native `StreamAgentStateUpdates` subset documented in
`packages/adapters/src/agy-stream.ts`; every identifier, path, token count,
message, tool payload, and binary byte in this directory is synthetic.

The turn-one usage trace deliberately includes a repeated reading and a lower
reading after its high-water mark. They are observed-shape negative inputs used
to freeze monotonic ACP usage emission; they are not claims about token billing.

`turn-correction.json` uses that same observed cumulative planner-step shape to
model a same-length replacement followed by growth. Its text is synthetic; the
fixture freezes the required truthful handling of a snapshot that is not an
append, rather than claiming that exact prose came from a provider session.
`turn-held-bracket.json` puts a bracket that is not a link in one planner step,
followed by a tool step and another planner step. The update that finishes the
first step lists the tool step ahead of it.

`turn-generated-image.json` freezes the existing native GENERATE_IMAGE union
shape; the fake substitutes a private disposable path and writes synthetic PNG
signature bytes so the real application layer, not the pure translator, owns IO.

`turn-subagent-image.json` uses the step and field names read from AGY 1.6.2's
stored conversation and protobuf descriptors for a picture made by its
image-generator subagent. It is not a capture of the stream.

The fake CLI exposes the same local health, model, and Connect streaming routes
the production native adapter calls. Tests therefore execute the production
native profile, in-process ACP facade, `AgentRuntime`, attachment mapper,
structured-output envelope parser, and status-card renderers. The helper does
not contact a provider, read a user conversation, or claim model correctness.
Its two synthetic model rows differ only by a baked effort label so tests can
observe literal, per-invocation `--model` bindings without a self-report.

Unknown fields remain opaque fixture data. In particular, tool payload bodies
and binary attachment bytes are never reinterpreted as thinking or visible
model text.
