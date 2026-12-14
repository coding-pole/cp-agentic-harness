# NFR catalog by product type

A starting list. Propose the categories that fit, with a recommended target, and let the user change them. A target is a number with a unit and a condition, or a testable statement. "Fast" is not a target.

## Every product

| Category | Example target |
| --- | --- |
| security | All data is encrypted in transit; secrets are never stored in the repository |
| privacy | Personal data is deleted within 30 days of an account closing |
| availability | 99.5% monthly uptime for the ordering flow |
| observability | Every failed request is logged with a correlation ID and visible in one place |
| accessibility | The main flows meet WCAG 2.1 AA |
| compliance | Names the regulation that applies, or "none known" |

## Web app

- performance: page load under 2 s at the 95th percentile on a mid-range laptop and 4G; interaction response under 200 ms
- browser support: the last two versions of the major browsers
- accessibility: keyboard-only use of the main flows

## API or service

- performance: p95 latency under 300 ms at the expected load; stated peak requests per second
- availability and recovery: a stated recovery time and recovery point after an outage
- rate limits and abuse protection; backward compatibility of the public contract for a stated period

## Mobile app

- performance: cold start under 3 s on a mid-range device; smooth scrolling (no dropped frames in the main lists)
- offline behaviour: which flows work offline and how conflicts resolve
- supported OS versions; battery and data use limits

## CLI or library

- supported runtimes and platforms; install size; startup time
- backward compatibility policy; documentation coverage of the public surface

## Data pipeline

- freshness (how old the data may be), throughput, correctness checks, replay after failure
- retention and lineage

## Scope

`Scope:` is `all` when the target holds for every release, or a release ID when it only applies to one (for example a PoC that is allowed to be slow).
