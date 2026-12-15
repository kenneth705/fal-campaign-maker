# Story Breakdown Craft: Short Story → Acts → Scenes → Clips

Working reference, distilled from Linda Cowgill's *Writing Short Films*, adapted for an
AI film pipeline: each clip is one continuous generated shot (4–8 s), each scene a run
of clips in one place/time, each act a movement of the story.

## Foundations

- Drama requires two things: a protagonist who takes action to achieve something, and
  conflict meeting that action. The formula: a hero / who wants something / takes
  action / meets conflict / leading to a climax / and a resolution.
- Answer three questions before structuring: what does the protagonist **want**
  (external goal — drives plot), **why**, and what do they **need** (unconscious —
  often contradicts the want; the contradiction is where depth lives)?
- **Emotion is the story.** Plot the audience's emotional arc across the board and vary
  it scene to scene — never flat repetition. Emotion becomes legible through
  relationships: a character who affects no one affects no audience.
- **Character is action.** A trait never dramatized doesn't exist. Character is revealed
  by choices under stress; deliberation itself is dramatic action — give it a clip.
- **Show, don't tell.** The audience can't re-read a confusing moment. Behavior over
  speech, image over explanation, reaction over narration.
- Shorts aren't small features: the inciting incident may predate the film; the
  protagonist may not change — their action can change others instead.
- The antagonist needn't be a villain — just the person who blocks the goal, with a
  want as strong as the protagonist's. Lock the pair together: no compromise possible,
  evenly matched. Personalize impersonal opposition (the old man's fish is his own age).
- Theme must be clear by the final board; the climax makes it concrete — who succeeds
  and why determines the meaning of the work.

## Beat extraction and coverage — do this FIRST

The main failure of automated breakdown is silently dropping material. Prevent it:

1. Read the whole story; note what it made you feel and where.
2. Identify the spine: protagonist, want/why/need, opposition, and the dramatic
   question phrased as a question ("Will X get Y?").
3. **List every story beat, numbered, in order.** A *story beat* = one unit of change:
   someone wants something, something happens, the situation is different after — a rich
   short story yields ~10–30. Quiet beats count — a realization or held look is a beat.
   Note each beat's source passage. (Terminology: a **story beat** is this macro unit,
   usually dramatized as one scene; a **shot beat** is the micro unit inside a scene —
   one attack, counter, pause, or reaction — and gets one clip.)
4. Mark landmarks: inciting incident, act turns, midpoint reversal, main crisis,
   climax, resolution, plant/payoff pairs.
5. Flag unfilmable passages (interiority, summary, reported speech) for conversion —
   never skip them, never leave them as narration inside a video prompt.
6. **Budget before writing**: Cowgill — a ~30-min film moves through 7–8 main
   movements → 15–20 scenes (past ~25 is too much material); a 15-min middle holds
   ~5–7 scenes; under 3 minutes = setup, conflict, climax, nothing else. Pipeline —
   one story beat = one scene of roughly 2–6 clips (one per shot beat); keep the whole
   board under ~100 clips (fewer when most carry dialogue) or generation runs out of
   output room and material vanishes silently.
7. **After drafting, verify**: every story beat maps to ≥1 clip (usually a scene of
   them), or is consciously cut with a stated reason. Cut whole subordinate beats,
   never shave everything thin.

## Acts

Three movements, containers of momentum, not equal thirds. Strongest image at each
act's end.

**Setup.** Orient (who, where, tone) and present the conflict — nothing else.
Over-setting-up is the classic short-film failure; at the start the audience needs only
a *hint* of who the character is. Two components: main exposition (only what's vital
and can't be dramatized in time) and the inciting incident (which may precede the film
itself). At most three scenes to open anything up to 30 minutes; under 15 minutes,
conflict by the second scene at the latest. For every fact ask: what
is essential? what can be held back? what can be implied? Plant now what the ending
pays off — early plants look incidental, late ones look contrived. Open at a point of
decision or on a change in the environment; raise more questions than you answer.

**Middle.** The longest section and where the battle is won or lost. Engine =
cause-and-effect rising action: act → conflict → reaction → new action, every scene
causing the next. State the protagonist's plan early, in one plain line. Vary the
obstacles (antagonist, physical, inner, mystic forces — the supernatural and fate,
which also covers chance and moral dilemmas); repeating one type feels monotonous. Conflict rises in waves with temporary fixes that can't last. The hero must
win some and lose some — unbroken success kills suspense. Bring the antagonist in at
the earliest logical moment. Shorts put the major reversal at the **midpoint**: a turn
in a new direction, or a pseudo-solution — the problem seems solved and the solution
breeds a harder problem. Suspense: jeopardy sustained, ticking clock, crosscutting to a
danger the character can't see. Predictability is the enemy; foreshadow possibility,
never certainty.

**Ending.** Main crisis forces the struggle into the open; the climax answers the
dramatic question **as a visible event** — visual and visceral, never merely internal.
The climax is the reference point: any scene not building toward it gets cut. Shorts
resolve by twist, irony, or character revelation, delivered through action — never
"and then I realized…", never a flashback as exposition patch. Resolution: one scene —
realign the world, land one final insight, stop. Budget 2–5 scenes for the whole ending.

## Scenes

A scene is a **unit of action**: one event, one place, one time, one dramatic intent.
New location, time jump, or new goal = new scene.

- **Every scene turns**: someone wants something; something changes. If nothing
  changes, fold it into a neighbor.
- **One main point per scene.** Two equal ideas = two scenes.
- **Enter late, leave early.** Start at the last possible moment; end when the point is
  made; skip greetings, entrances, exits.
- **The button**: the scene's own conflict starts within moments of opening. Build
  least → most important; strongest line and image last.
- Boundaries can bleed: a scene may complete by implication in the next (show the
  result, not the decision). A run of scenes around one incident is a **sequence** and
  plays as a unit — many great shorts are one long sequence.
- Before writing a scene know: who's in it, where, what each wants, what each needs
  (the subtext), their attitudes, and where the tension comes from.
- Choose setting actively — time of day, weather, atmosphere mirror or counterpoint the
  interior state. Give characters props and business.

## Clips

A clip is **one continuous shot**: one shot beat, one camera idea, 4–8 seconds. Never a
whole scene in one clip. ("Prefer fewer, denser clips" means don't fragment one action
across near-identical shots — never drop beats. Density = fewer scenes, not fewer beats.)

- **One shot beat, one clip**: attack, counter, pause, reversal, reaction each get a
  shot. A held silent reaction is a beat — often the strongest.
- **Vary shot size**: establish wide on location change, work in mediums, land
  emotional beats in close-up; never two identical framings back-to-back.
- The scene's turn must be *visible inside* a clip — a face, a gesture, an object
  changing hands.
- **Business is characterization**: small physical actions keep shots alive; business
  that contradicts the dialogue says more than a speech.
- **Fully self-contained prompts**: each clip's video prompt carries subject, action,
  setting, framing, movement, lighting, mood. Never "same as before." Continuity =
  repeating the same prop/wardrobe/lighting/location wording in every clip of a scene.
  Dialogue never goes in the video prompt unless the model's guide says it renders speech.
- **Image prompt = one still frame** (no camera movement): the clip's defining moment.
  `first-frame` when the clip literally begins on it; `reference` when it only anchors
  look and composition.
- End each scene's run — and each act's — on its strongest image.

## Dialogue

Four functions only: advance plot, reveal character, deliver unshowable information,
set tone. A line doing none gets cut. Action drives 99 of 100 film stories.

- Dialogue is the *illusion* of conversation: short, ordered sentences understood on
  first hearing. Most speeches 1–2 lines; scrutinize anything over four or five;
  monologues are theatrical, not filmic — except a powerful, motivated self-revelation,
  where the speech *is* the event. Build speeches to the strongest line last.
- **Subtext is what you write around.** On-the-nose emotion rings false; people conceal
  and deflect. Per scene ask: what must be said, what can be implied, what needn't be
  said at all? When words and actions point different directions, the scene lives.
- **Dramatize prose summary**: "she explains the plan" becomes the actual scene — who
  says what, who resists, what changes. Exposition hides inside friction; nobody briefs
  the audience.
- Craft: characters rarely use each other's names; replace yes/no with a nod or look;
  save curses so they detonate; twist clichés or cut them; the film's last line is the
  one the audience carries out.
- Format: `NAME: line`, one spoken line per row, exact known character names. Every
  scene where characters interact needs dialogue carrying the scene's turn — in-voice,
  never narration read aloud.

## Voiceover

Shorts tolerate narration far better than features — it conveys information fast and
the short runtime keeps it fresh. Use VO for: compressing exposition while the image
does something else; irony and interiority (commenting *against* the image, e.g.
*Ray's Male Heterosexual Dance Hall*); a told/remembered frame; binding vignettes into
one narrated spine. Never use VO to describe what the image shows, deliver a revelation
that should be dramatized, or patch a broken opening.

VO span convention (a planning convention — nothing downstream turns dialogue into
audio yet; it records intent consistently): decide spans and their exact text at
planning; one consistent label (`NARRATOR:` / `NARRATOR (CONT'D):`), never tagged in
the `characters` array; split the span text across the covered clips' dialogue fields;
size durations to the share read aloud (seconds ≈ words ÷ 2.5) — durations are advisory
and most models cap ~4–15 s, so keep any one clip's share to roughly 10–20 words
(≈4–8 s).

## Converting prose devices

- Interior monologue → held reaction shot, betraying business, or a VO line if a VO
  frame exists.
- Summary/time jump → 2–4-clip montage of concrete progressing action, or cut the jump
  (jumps *between* scenes are free; inside a scene, split).
- Reported speech → the actual scene with resistance.
- Narrator's judgment ("he was cruel") → a clip where the cruelty happens.
- Backstory → one planted object/line that implies it; flashback only if structural.
- Stated feeling → the behavior of the feeling; what a character *fails* to do is
  filmable when the expectation was planted.

## Worked micro-example

Source prose: *"After the funeral, Maya drove to her sister's house to return the keys.
They argued about the will, and Maya left knowing she would never come back."*

Beats: (1) Maya alone with the keys — quiet beat; (2) arrival at enemy territory;
(3) the argument, turning on the unforgivable line; (4) the exit — decision shown, not
told. Two scenes: the car, then the house. The argument scene as clips:

- Wide: porch, door opens, stiff greeting held a beat too long (establish + button —
  the coldness *is* the conflict).
- Medium: kitchen, Maya sets the keys on the table (business carrying subtext:
  returning keys = returning the relationship).
- Medium close: sister pushes them back — "Dad wanted you to have them." (attack;
  subtext is guilt, not generosity).
- Close-up: Maya, quiet, strongest line last — "He wanted a lot of things." (the turn).
- Close-up, silence: the sister absorbing it (the held beat that carries the change).
- Wide from inside: Maya walking out through the open door, keys still on the table
  (leave early; the decision shown by the object left behind).

One shot beat per clip, one framing each, self-contained, the kitchen and the keys
repeated as anchors.

## Shapes worth stealing (Cowgill's recurring case studies)

- *Life Lessons* — locked pair, need contradicts want, protagonist doesn't change; the
  cycle proven in the resolution is the theme.
- *The Lunch Date* — single incident, near-wordless, one location sequence, twist that
  recontextualizes everything.
- *Occurrence at Owl Creek* — pure physical jeopardy in images, ticking clock, earned
  twist ending.
- *PEEL* — one escalating standoff, opens mid-conflict, a single prop structures it,
  nobody changes.
- *Ray's Male Heterosexual Dance Hall* — comic vignettes strung on ironic first-person
  VO, closing on a button, not a resolution.

## Failure modes to check

1. **Silent compression** — flattened busy scenes, dropped quiet beats. Antidote: the
   beat map and budget, made first, verified after.
2. **Summary instead of drama** — "she explains" clips. Convert, don't paraphrase.
3. **Front-loaded exposition** — biography before conflict. The audience sits up at
   the conflict.
4. **Sagging middle** — one obstacle type, no stated plan, no midpoint turn.
5. **Internal climax** — restage the answer as a visible event.
6. **Cross-referencing clips** — repeat anchors verbatim instead.
7. **Caps** (≤8 acts, ≤12 scenes/act, ≤12 clips/scene): if the story needs more, split
   the act — don't cram; state what was merged.
8. **Invented entities** — exact known names only; unknowns described generically.
9. **Revision drift** — change only what was asked; reproduce the rest exactly.

## Final checklist

- [ ] Want/why/need identified; dramatic question phrased as a question
- [ ] Numbered story-beat map; every beat → ≥1 clip, or consciously cut with a reason; board < ~100 clips
- [ ] Setup within three scenes (conflict by scene two when short); a plant pays off in the ending
- [ ] Plan stated; obstacles varied; wins and losses alternate; midpoint turns
- [ ] Climax visual, answers the question; every scene leads to it; resolution = one scene
- [ ] Every scene turns, one point, enters late, leaves early, ends strongest
- [ ] Every clip one shot beat, one framing, self-contained, anchors repeated
- [ ] Shot sizes vary; emotional beats in close-up
- [ ] Dialogue short, actable, subtext under pressure; prose fully dramatized
- [ ] VO spans labeled consistently, split across clips, durations match read time
- [ ] Emotional arc varies scene to scene; last line and image are the strongest
