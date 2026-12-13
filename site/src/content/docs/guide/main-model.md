---
title: Choosing a main's model
description: Set a model for one new main or let Jev choose by topic, then check which choice the tower recorded.
---

To choose a model for one new main, pass its full `provider/model-id` as `model` to `boss_open_main` or `boss_fork`.
Use a model you're signed in to.
To fix its reasoning effort, pass `thinking` with `model`, for example `"thinking": "medium"`.
A fork reports `model: pending tower pick` if the tower still has to choose.

## Choose by topic

Without `model`, the tower can ask Jev to classify a new coordinator or standing main.
It sends the topic name, scope and repositories, the main's kind, and the sender's name and kind, not the request text.
Trains and integrators skip this step.

Put this example in `.pi/jev-picks.json` in the target checkout, replacing the model with one you have.
For a rule across projects, use `~/.pi/agent/jev-picks.json`.

```json
{
  "mainModel": {
    "criteria": {
      "billing": {
        "description": "Implement invoices and payment reconciliation.",
        "kinds": ["coordinator"],
        "result": {
          "model": ["openai-codex/gpt-6.3-astra", "claude-bridge/claude-opus-5-5"],
          "thinking": "medium"
        }
      }
    }
  }
}
```

In a category's `result` or in `mainModel.fallback`, set `model` to one exact `provider/model-id` or a nonempty list of distinct models in order of preference.
At launch, the tower picks the first model in the session's catalog that you're signed in to and that supports the requested thinking.
If none qualifies, pi uses its defaults.
The `model:` line explains each skip, for example `skipped openai-codex/gpt-6.3-astra has no configured authentication`.
If you mistype a model name, `sb_doctor` warns you without blocking the other candidates.
The tower doesn't probe providers for outages or switch models after launch.

With this rule alone, a standing main keeps pi's default without a classifier call.
If the configuration is invalid, `sb_doctor` names the file and key.
A new automatic choice fails until you fix it, but you can still give a model explicitly and get a warning.

## Check the choice

The tower's result and the new main's first prompt might say `model: billing → openai-codex/gpt-6.3-astra · medium (Jev 0.86)`.
Here `billing` is the category and `0.86` is Jev's confidence.
`(given)` means the caller chose the model.
`pi default (no categories)` means no rule applied.

The tower saves the candidate list and the choice with the topic.
A retry, revival or successor uses that record, marked `(recorded)`, even after a configuration change.
Changing a rule never switches a running main's model.
If the result uses `thinkingBias` instead of `thinking`, `auto` means the effort can vary from prompt to prompt.

On the local situation board, hover over the model beside the main's name to see the source and, when available, the category.
In `board_read`, look for `model` on the local row.
