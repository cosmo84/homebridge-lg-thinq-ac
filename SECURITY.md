# Security Policy

## Supported versions

Security fixes go into the latest release, which is published to npm under the
`latest` tag. Beta versions (`beta` tag) are for testing and are superseded by
the next release. Older versions are not patched; please upgrade.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report them privately through GitHub instead:
[Report a vulnerability](https://github.com/cosmo84/homebridge-lg-thinq-ac/security/advisories/new)
(or the *Security* tab → *Report a vulnerability*).

A useful report includes:

- the plugin version and your Homebridge and Node.js versions,
- what an attacker would need (for example network access, a Homebridge
  plugin, or control over data returned by the ThinQ API),
- steps to reproduce, and the impact you expect.

Never include your ThinQ Personal Access Token or other credentials in a report.

This is a single-maintainer project maintained in spare time. You will get a
reply as soon as possible. Fixes are released on npm and disclosed in a GitHub
security advisory once users have had a chance to update, with credit to the
reporter if wanted.

## Scope

In scope: this plugin's code and its published npm package.

Out of scope: LG's ThinQ cloud service and apps, Homebridge itself, and
HomeKit. Please report those to their respective vendors.
