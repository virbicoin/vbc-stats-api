# Security Policy

vbc-stats-api is the agent that reports an Ovbc node's state to
[VBC Stats](https://stats.virbicoin.com). It reads the node over JSON-RPC and logs in to the
stats server with a shared secret (`WS_SECRET`).

## Supported Versions

Only the latest commit of `master` is supported: the production reporters run it.

## Reporting a Vulnerability

**Do not open a public issue, pull request or discussion for a security problem.**

Report it privately through either channel:

1. **GitHub Security Advisories (preferred).** Open the repository's
   [**Security** tab → **Report a vulnerability**](https://github.com/virbicoin/vbc-stats-api/security/advisories/new).
   Only you and the maintainers see the advisory.
2. **Email.** Write to [security@virbicoin.com](mailto:security@virbicoin.com). The project
   does not publish a PGP key, so email is not end-to-end encrypted: for details that must stay
   confidential, use the GitHub channel or ask in your first message for another way to send
   them.

Please include the affected part, the impact, and steps or a script that reproduce it. We aim
to acknowledge a report within a few business days. There is no paid bug bounty.

## Scope

In scope, for example: a way to make the agent disclose its shared secret, send the node
anything other than the reads it needs, or stop reporting for good.

Known and accepted: `web3` 0.15.3 has a low-severity advisory (GHSA-27v7-qhfv-rqq8) about how
it stores private keys. The agent holds no keys and uses web3 only to read the node.
