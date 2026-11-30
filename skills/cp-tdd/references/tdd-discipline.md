# Test-first work within a cp checkpoint

## Choose a behavior to prove

Find the public boundary that exposes the next requirement. Derive the expected result from the requirement. Keep mocks at boundaries where they make the scenario controllable and the assertion easier to interpret.

## Record a meaningful red

Add a focused test and use the profile's targeted test command through cp-tdd. Read the failure closely enough to confirm it identifies the missing behavior. A setup failure diagnoses the fixture or environment and needs attention before you move on.

## Prove green and improve the structure

Add the behavior needed to pass the focused test. Run the targeted command again and capture green. V03 recorded an attempted green as invalid because the command failed. If you refactor, rerun the checks that establish the behavior and refresh evidence affected by the edit.

## Close the checkpoint

Run the phase's required checks. Give the runner the recorded red and green evidence for this step and the final check outcome for the final code. Use the [evidence format](red-green-evidence.md) to bind commands, results and hashes to the attempt.

## Sources

- [Beck, Test-Driven Development: By Example, 2002](https://ptgmedia.pearsoncmg.com/images/9780321146533/samplepages/0321146530.pdf) and [Fowler, TestDrivenDevelopment](https://martinfowler.com/bliki/TestDrivenDevelopment.html)
- [Pocock TDD notes, MIT, abeeaf9](https://github.com/mattpocock/skills/tree/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/engineering/tdd) and [V03 evidence](../../../docs/research/sources-rewrite.md#pilot-provenance-for-b-d-and-g)
