## Agent behavior

- **Zero runtime dependencies.** Node >= 22.15 only (native `zlib` zstd). Do not add a
  package for YAML, ZIP, or argument parsing; the hand-rolled readers in `src/` are
  intentionally scoped to what DSH writes and are tested against the real layout.
- **Never touch credentials or copy session material into the repo.** Tests use the
  synthetic logs in `test/fixtures.mjs`. The opt-in real-corpus test
  (`AGENT_REQDUMP_TEST_REAL=1`) asserts structure only and writes nothing.
- **Keep the three fidelity tiers distinct.** `logical` records come from the log and are
  exact; `wire` bodies come from ported adapter code and must list every deviation in
  `fidelity.notes`; `captured` is verbatim. Do not "improve" a wire body beyond what the
  adapter sends.
- **Port, don't invent.** When DSH changes an adapter, re-port from the installed source
  under `$DSH_INSTALL_DIR/node_modules/@deepseek-ai/<pkg>/src/` (readable with the Host
  file-read tool; `rg`/`ls` cannot open the ASAR). Record the version ported in the
  module header and in `fidelity.notes`.
- **Surface semantics.** `replace` endpoints are positions on the current surface, not
  seq comparisons. Keep `sourceEventSeqs` self-check warnings; a silent mismatch means
  the projection is wrong.
- **Style.** Concise, no defensive scaffolding, English comments, `node --test`.
  Verify every change with `node --test` and, when touching `src/dsh/`, with
  `AGENT_REQDUMP_TEST_REAL=1 node --test test/real.test.mjs`.
