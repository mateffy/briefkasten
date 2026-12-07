# Contributing

Thank you for helping with briefkasten.

This repository is a **mirror**. briefkasten is developed in a larger development tree, and this
repository is generated from it at each release: the packages as they are published on npm. A
change made here directly would be overwritten by the next release.

That does not mean your change is lost:

- **Issues** are welcome here: bugs, questions, ideas.
- **Pull requests** are welcome too. A maintainer reviews it here, applies it upstream, and it
  arrives in this repository with the next release. Your pull request is then closed with a link
  to the release that has it, and you are credited as a co-author.

Before you open a pull request:

1. `pnpm install`, then `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm fmt:check` and
   `pnpm test:coverage` pass.
2. Each source file keeps its colocated `*.test.ts`, and new code comes with tests. Every package
   is held to 100% coverage of statements, branches, functions and lines, per file. Code no test
   reaches is deleted, not excluded: only generated files may be left out. Each package's
   `src/meta.test.ts` checks this (`@briefkasten/testing`).
3. No `any`, no type assertions.

Security problems go by email, not to an issue: see [SECURITY.md](SECURITY.md).
