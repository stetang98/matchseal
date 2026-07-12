# MatchSeal Logo Generation v1

Generated on 2026-07-12 with OpenAI's built-in image generation tool. The
image is an AI-generated brand asset and must be disclosed in
`THIRD_PARTY_NOTICES.md` before submission.

## Prompt

```text
Use case: logo-brand
Asset type: square app icon and hackathon project logo
Primary request: Create a distinctive, minimal symbol for "MatchSeal", an
offline-first football match record and settlement application.
Subject: An abstract official match seal combining a football pitch center
circle, a signed check mark, and three small peer-to-peer connection nodes. It
should read instantly as football plus verified agreement, not as cryptocurrency
speculation.
Style/medium: crisp flat vector-like brand mark, geometric, professional
sports-operations identity, high legibility at 32px, no gradients, no 3D, no
mockup.
Composition/framing: one centered compact emblem, generous even padding, exact
1:1 square.
Color palette: graphite black, clean white, vivid signal red, small fresh green
accent. Balanced multicolor, strong contrast.
Text: no words, no letters, no numbers.
Background: perfectly flat solid #ff00ff chroma-key background for removal. The
background must be one uniform color with no shadows, gradients, texture,
reflections, floor plane, or lighting variation.
Constraints: emblem edges must be crisp and fully separated from background;
use no #ff00ff in the emblem; no cast shadow, no contact shadow, no watermark,
no border frame.
Avoid: generic shield crest, crypto coin, dollar sign, trophy, national flag,
betting imagery, overly detailed football panels.
```

## Processing

The generated source was saved as `matchseal-logo-v1-source.png`. The flat
magenta background was removed locally with Codex's `remove_chroma_key.py`
helper using border auto-key detection, a soft matte, and despill. The resulting
`matchseal-logo-v1.png` is a 1254 x 1254 RGBA PNG. The submission copy
`matchseal-logo-480-v1.png` was resized locally to 480 x 480 and remains below
2 MB.
