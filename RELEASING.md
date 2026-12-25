# Releasing the open packages

Pushing a tag `vX.Y.Z` runs [`release.yml`](.github/workflows/release.yml). It tests everything, then publishes:

| Where | Package |
| --- | --- |
| npm | `@thewavly/sdk`, `@thewavly/mcp`, `@thewavly/verify`, `@thewavly/guard`, `@thewavly/merchant` |
| PyPI | `thewavly` |
| MCP Registry | `io.github.rudraswami/wavly` |

The tag must match the version in every `package.json`, `sdk/python/pyproject.toml` and `server.json`, or the run stops before publishing.

## One-time setup (account owner)

These need the owner's own npm and PyPI sign-ins, so they can't be done from the workflow.

1. **npm organisation.** Signed in at npmjs.com, create the free organisation `thewavly` (Add Organization, Unlimited public packages, free). The `@thewavly/` scope only exists once it does.
2. **npm token.** npmjs.com, Access Tokens, Generate New Token, Granular Access Token: name it `thewavly-open release`, give it Read and write on the `@thewavly` scope (or all packages for the first publish), allow it to bypass two-factor authentication for publishing, and an expiry of 30 days is enough.
3. **GitHub secret.** In this repository: Settings, Secrets and variables, Actions, New repository secret, name `NPM_TOKEN`, paste the token.
4. **PyPI trusted publisher.** Signed in at pypi.org: Your account, Publishing, Add a new pending publisher, GitHub. PyPI project name `thewavly`, owner `rudraswami`, repository `thewavly-open`, workflow `release.yml`, environment `pypi`. No token is stored anywhere.

After the first release, npm trusted publishing replaces the token: on each package's Settings page on npmjs.com, add a trusted publisher for GitHub Actions with `rudraswami` / `thewavly-open`, workflow `release.yml`, environment `npm`, and allow `npm publish`. npm then treats the setup as pending until one publish goes through it. Once all five packages show it, set Publishing access to require two-factor authentication and disallow tokens, delete the `NPM_TOKEN` secret and revoke the token on npmjs.com. The workflow needs no change: npm 11.5.1 or newer tries trusted publishing first, and with the secret gone it has no token to fall back on.

## Each release

```sh
git tag vX.Y.Z && git push origin vX.Y.Z
```

Watch the run under Actions. A job that fails can be re-run from there; npm and PyPI refuse a version that is already published, so bump the version for any change after a package is out.
