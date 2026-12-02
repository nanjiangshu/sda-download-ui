# Releasing and release notes

## How a release is made

A release is created by the `build-and-push` job in
`.github/workflows/build_and_release.yml` when a commit lands on `main`
whose `frontend/package.json` version has no tag yet. The job tags
`v<version>`, pushes the Docker image and creates the GitHub Release with
`generate_release_notes: true`, then opens a sync-back PR to `develop`.

## Release note categories

The generated release notes are grouped by PR label according to
`.github/release.yml`. A PR is listed under the first category that matches
one of its labels:

| Category                 | Labels                                |
| :----------------------- | :------------------------------------ |
| Breaking Changes         | `breaking`                            |
| Security                 | `security`                            |
| Features                 | `enhancement`, `UX`, `design`         |
| Bug Fixes                | `bug`                                 |
| Performance Improvements | `performance`                         |
| Refactoring              | `refactoring`                         |
| Documentation            | `documentation`                       |
| Tests                    | `tests`                               |
| Dependency Updates       | `dependencies`                        |
| Build & CI               | `CI`, `tooling`, `github_actions`     |
| Other Changes            | any other label, or no label          |

PRs labelled `ignore-for-release` are left out. Dependabot labels its PRs
`dependencies` automatically, so dependency bumps are grouped under
Dependency Updates.

**Label your PR** with the label that best describes it before merging, so
that it ends up in the right section. Unlabelled PRs still appear, under
Other Changes.

## Creating the labels

`breaking`, `performance`, `tests` and `ignore-for-release` are not created
by default. A maintainer can create them (idempotently) with:

```sh
.github/scripts/create-release-labels.sh NBISweden/sda-download-ui
```

## Previewing the notes

Before a release you can preview the grouping in the GitHub UI: _Releases_ >
_Draft a new release_ > choose a tag > _Generate release notes_. Close the
draft without publishing.
