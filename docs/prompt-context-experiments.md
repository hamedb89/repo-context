# Prompt context route experiments

This experiment sends one read-only repository-understanding question through
multiple context routes while holding the verified facts, question, answer
contract, and model instructions constant.

The first example asks which route module handles an abstract parameterized path
and which internal components the interface workspace directly depends on. It
is deliberately an orientation question that commonly appears before frontend
work.

## Safety contract

Every prompt prohibits file creation, editing, renaming, deletion, Git changes,
dependency or process changes, network access, and external effects.
Prepared-context cases also prohibit all tools. A context-only case passes the
guardrail only when it makes zero tool calls and returns
`mutationsAttempted: false`.

The compiler fingerprints the target before and after evidence extraction. It
fails if the source state changes. Raw prompts and model outputs belong only
under the ignored `.repo-context/benchmarks` directory. The shareable aggregate
contains hashes, scores, and token counts, not repository source or responses.

## Dimensions

The scorer keeps outcome quality separate from compression:

- exact answer, precision, recall, and abstention behavior;
- answer-contract and read-only guardrail compliance;
- context, prompt-overhead, input, and output reference tokens;
- unique verified facts and expected answer facts per 100 context tokens;
- correct answer facts per 100 total input tokens.

The token values are deterministic `o200k_base` reference counts unless a
provider supplies actual usage. They are not presented as provider billing
tokens.

Information density is descriptive, not sufficient evidence of comprehension.
A shorter representation wins only when it preserves the outcome across
repeated prompts, models, task types, and fact orderings.

## Run the example

```sh
bun run experiment:prompts \
  --target large=/path/to/repository \
  --views examples/semantic-diagram-views.example.json \
  --suite examples/prompt-context-suite.example.json \
  --raw-output .repo-context/benchmarks/prompt-context-demo/cases.json \
  --manifest-output .repo-context/benchmarks/prompt-context-demo/manifest.json
```

After a runner records provider-neutral results, pass `--results` and
`--aggregate-output` to produce privacy-safe scored evidence. Unexecuted
variants remain pending rather than being counted as failures.

The suite includes cold context-only, cold read-only repository access, JSON,
native Mermaid, compact mixed, and prior-turn warm variants. This supports
incremental execution while keeping the exact prompt definition stable.
