## Summary

_What changed and why. Keep it short; link to the ticket or issue if one exists._

## Change type

- [ ] Installer / wrapper
- [ ] Extension / skill / prompt / theme
- [ ] Docs
- [ ] CI / release
- [ ] Pin PR (update a `config/default-extensions.json` fork tag)
- [ ] Other

## Validation

_Checks you ran and their outcome (see [CONTRIBUTING.md](../CONTRIBUTING.md#validation))._

## Pre-review checklist

- [ ] Change preserves the [safety requirements](../AGENTS.md#safety-requirements)
- [ ] Relevant tests or smoke checks pass
- [ ] Docs updated where a user-visible change warrants it
- [ ] Diff contains no secrets, local paths, or unintended generated files

---

## Pin PR (optional — delete this section if unused)

_Only for `config/default-extensions.json` fork-tag updates; title and body conventions are in [CONTRIBUTING.md](../CONTRIBUTING.md#pull-requests-and-ci)._

---

## Install this branch

```sh
curl -fsSL https://raw.githubusercontent.com/diegopetrucci/the-last-harness/<branch>/install.sh | bash -s -- --ref <branch> --track ref
```
