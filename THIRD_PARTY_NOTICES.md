# Third-Party Notices

A11yLens is licensed under the MIT License (see `LICENSE`). It relies on the following approved external npm dependencies, each governed by its own license. None of these external libraries are misrepresented as first-party code.

## Runtime Dependencies

| Package | Version | License | Classification | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `axe-core` | `4.14.1` | MPL-2.0 | Mandatory runtime | Automated WCAG / DOM accessibility rule evaluation engine (Deque Systems, Inc.) |
| `playwright` | `1.65.2` | Apache-2.0 | Mandatory runtime | Local headless Chromium automation and network/CDP control (Microsoft Corporation) |
| `playwright-core` | `1.65.2` | Apache-2.0 | Mandatory transitive | Core browser automation runtime required by `playwright` (Microsoft Corporation) |

## Development Dependencies

| Package | Version | License | Classification | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `typescript` | `7.0.2` | Apache-2.0 | Development | TypeScript compiler (`tsc`) (Microsoft Corporation) |
| `@typescript/typescript-*` (20 platform variants, enumerated in the lockfile and SBOM) | `7.0.2` | Apache-2.0 | Optional dev binary | Platform-specific native TypeScript compiler binaries (Microsoft Corporation); only the applicable variant is installed |
| `@types/node` | `26.6.11` | MIT | Development | Node.js TypeScript type definitions (DefinitelyTyped contributors) |
| `undici-types` | `8.9.0` | MIT | Transitive dev | Undici type definitions required by `@types/node` |

## License Notes

- **MPL-2.0 (`axe-core`)**: File-level weak copyleft. A11yLens consumes `axe-core` unmodified as an external npm package; it does not vendor or modify `axe-core` source files. Users distributing bundled copies of `axe-core` must preserve its MPL-2.0 license notice.
- **Apache-2.0 (`playwright`, `playwright-core`, `typescript`, `@typescript/typescript-*`)**: Permissive license with patent grant; original copyright and license notices remain intact in `node_modules/`.
- **MIT (`@types/node`, `undici-types`)**: Permissive license; original copyright notices remain intact in `node_modules/`.
