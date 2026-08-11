/**
 * The feel store: every gun-feel number, in one mutable object.
 *
 * CLAUDE.md: "Every gun-feel constant is a `leva`-exposed value in the feel lab.
 * **Never hardcode a feel number.** If you typed a magic number into recoil,
 * particle, or camera code, it belongs in config." This is that config. Nothing
 * under `game/`, `feel/` or `render/` may write a recoil, shake, tracer or flash
 * constant inline — it reads from here, and the feel lab writes here.
 *
 * ── Which numbers the lab may actually move, and which it may not ────────────
 *
 * This is the part that is easy to get wrong, so it is enforced by the shape of
 * the object rather than by a comment alone.
 *
 *  - `view` is client-only. Camera kick, viewmodel kick, trauma, tracers, the
 *    flash. Nothing on the server has an opinion about any of it, so it can be
 *    dragged live in a real match and the worst case is that it looks silly.
 *  - `sim` MIRRORS the weapon's authoritative numbers — rate of fire, spray,
 *    cone, damage. The server runs its own copy from `shared/config/weapons/`.
 *    Changing these on a connected client does not change the game; it changes
 *    what the client PREDICTS, which desynchronises prediction from authority
 *    and shows up as corrections. So they are editable only in the offline feel
 *    lab, where there is no server to disagree with, and the lab exports JSON to
 *    paste back into the weapon file.
 *
 * `simEditable` is what the lab checks before it lets a slider move.
 */

import { DEFAULT_LOADOUT, weaponByKey, type WeaponConfig } from "@steel/shared";

const DEG = 0.017453292519943295;

/**
 * What the store describes before a server has said otherwise.
 *
 * The default PRIMARY rather than `M1_WEAPON`: the store's initial values are
 * what the first frame renders with, and a client that started life holding the
 * sidearm's rest pose would pop the moment the first snapshot arrived.
 */
const DEFAULT_PRIMARY = weaponByKey(DEFAULT_LOADOUT[0]);

export interface ViewFeel {
  // --- camera kick ---------------------------------------------------------
  /** Degrees of upward camera kick per shot. */
  camKickPitch: number;
  /** Degrees of horizontal camera kick per shot; sign alternates. */
  camKickYaw: number;
  /**
   * Fraction of accumulated kick that returns. The brief's "returns to ~70% of
   * origin" — 0.7 means 30% of the kick is permanent until the player pulls
   * down, which is what makes a long spray require correction.
   */
  camReturnFrac: number;
  /** Degrees/sec the kick is applied at. High = snappy, low = a shove. */
  camRisePerSec: number;
  /** Degrees/sec the kick recovers at while the trigger is DOWN. Must lose to
   *  the climb, or the spray has no vertical pattern. */
  camReturnPerSec: number;
  /** Degrees/sec the view recentres at once the trigger is RELEASED. Must beat
   *  the climb, or the view creeps upward across a session. */
  camRecentrePerSec: number;

  // --- viewmodel kick ------------------------------------------------------
  // Deliberately a SECOND, independent system. CLAUDE.md: "Recoil is two
  // independent systems: camera kick (returns to ~70%) and viewmodel kick
  // (faster, more travel)." Coupling them to one spring is the classic mistake
  // and it makes the gun feel attached to the camera rather than held.
  vmKickBack: number;
  vmKickUp: number;
  vmKickRotDeg: number;
  /**
   * Approach rates, 1/s — NOT velocities, unlike the camera's deg/s above.
   *
   * A viewmodel offset is a few centimetres, so an absolute rate would be a
   * number with no intuition attached, and supplying one means multiplying it
   * by a constant somewhere in the spring. That constant would be a hardcoded
   * feel number, which is the thing this file exists to prevent.
   */
  vmRisePerSec: number;
  vmReturnPerSec: number;
  /** Positional sway from look movement, metres per rad/s. */
  vmSwayPerRadPerSec: number;
  vmSwayMax: number;
  vmSwayReturnPerSec: number;
  /**
   * How far the gun turns and rolls AT FULL SWAY, in degrees.
   *
   * These were `rotY = -swayX * 2.2` and `rotZ = swayX * 1.4` inline in the
   * spring — two multipliers bolted onto a config value to make its units work,
   * which CLAUDE.md calls "a hardcoded feel number wearing a disguise". A
   * radians-per-metre coefficient is also not a number anyone can picture. The
   * angle at the sway limit is: at 6.3° the gun visibly turns into the corner
   * on a fast flick, at 0 it stays rigid and slides.
   */
  vmSwayYawDeg: number;
  vmSwayRollDeg: number;
  /**
   * Resting viewmodel offset from the eye, metres, view space (+x right, +y up,
   * +z back). Lived in `useGameFrame` as three constants commented "a feel
   * number in waiting"; this is that wait being over.
   */
  vmRestX: number;
  vmRestY: number;
  vmRestZ: number;
  /**
   * How long the weapon is, in metres, along its longest axis.
   *
   * The model is scaled to this rather than being given a raw multiplier: a
   * glb arrives in whatever units it was authored in, and "0.0037" is not a
   * number anyone can sanity-check. A pistol is about 20 cm.
   */
  vmModelLengthMetres: number;
  /** How the model is turned to face down the camera's forward axis, degrees. */
  vmModelYawDeg: number;
  vmModelPitchDeg: number;
  vmModelRollDeg: number;

  // --- reload ---------------------------------------------------------------
  /**
   * The reload animation, as a pose the gun moves through.
   *
   * Driven by `local.reloadProgress`, which is derived from the PREDICTED
   * weapon, so the animation is on the same clock as the ammo — a reload that
   * finishes visibly before or after the magazine refills is worse than no
   * animation at all.
   *
   * Deliberately expressed as a target pose plus two timing fractions rather
   * than as a keyframe list. There is no rigged model yet (one of M1's two
   * blocked assets), so what exists is a box that dips out of frame, tilts, and
   * comes back — and every one of those is a number somebody will want to argue
   * about once a real viewmodel arrives.
   */
  /** How far the gun drops out of frame at the bottom of the reload, metres. */
  reloadDipMetres: number;
  /** How far it pulls back towards the camera at the same moment, metres. */
  reloadPullMetres: number;
  /** How far it rolls over, degrees — the wrist turning the weapon to the mag. */
  reloadRollDeg: number;
  /** How far it pitches down, degrees. */
  reloadPitchDeg: number;
  /** Fraction of the reload spent going down. The rest is the return. */
  reloadDownFrac: number;
  /**
   * Fraction of the reload the gun sits at the bottom before coming back.
   *
   * This is the beat the magazine change happens on. Without it the pose is a
   * single smooth dip and the reload reads as one motion rather than as three.
   */
  reloadHoldFrac: number;

  /**
   * The heal pose. Deeper than the reload and with no hold-and-return shape:
   * the gun goes down and stays there for the whole channel, because the hand
   * that would be holding it is holding a health pack.
   */
  healDipMetres: number;
  healRollDeg: number;
  /** Fraction of the channel spent lowering. The same again is spent raising. */
  healSettleFrac: number;

  // --- locomotion -----------------------------------------------------------
  /**
   * Metres of travel per full bob cycle.
   *
   * A DISTANCE, not a frequency, because the phase is driven by how far the
   * feet have gone rather than by a clock — see `feel/locomotion.ts`.
   *
   * The number to sanity-check it against is CADENCE, not the distance itself.
   * One cycle is two footfalls, so at `MOVE.maxGroundSpeed` of 6.2 m/s:
   *
   *     footfalls/s = 2 * speed / bobCycleMetres
   *     stride      = speed / footfalls-per-second
   *
   * This was 1.6 m, which is 7.75 footfalls a second on an 80 cm stride — a
   * sprint cadence played at double speed, and it read as hectic because it
   * was. 4.6 m is 2.7 footfalls a second on a 2.3 m stride, which is a person
   * running. `locomotion.test.ts` asserts the cadence stays human so this
   * cannot drift back by someone nudging a number that looks like an amplitude.
   */
  bobCycleMetres: number;
  /** Sideways and vertical bob amplitude at full walking speed, metres. */
  bobSideMetres: number;
  bobUpMetres: number;
  /** Multipliers on the amplitude in each stance. ADS is near zero on purpose. */
  bobSprintMult: number;
  bobCrouchMult: number;
  bobAdsMult: number;
  /**
   * How fast the STRIDE AMPLITUDE follows what the player is doing, 1/s.
   *
   * Everything that scales the bob is a step function: the stance multipliers
   * above (press RMB and the target drops to 18% of itself in one frame), the
   * ground solver's speed (Quake acceleration reaches full speed in about one
   * tick), and being airborne (a boolean). Applied directly, each is a visible
   * snap, and between them they cover aiming, sprinting, crouching, starting,
   * stopping and jumping — very nearly everything a player does.
   *
   * So they are multiplied into one amplitude and this is the rate that
   * amplitude eases at. At 9/s the half-life is 77 ms: fast enough that aiming
   * still feels immediate, slow enough that nothing jumps.
   */
  strideBlendPerSec: number;
  /** How far the gun slides and tips when strafing, metres and degrees. */
  leanSideMetres: number;
  leanRollDeg: number;
  leanYawDeg: number;
  /** How far it pushes away moving forward / pulls in moving back, metres. */
  leanForwardMetres: number;
  /** How fast the lean follows the input, 1/s. */
  leanApproachPerSec: number;
  /**
   * The idle: what the frame does when the player does nothing.
   *
   * A held breath is the only thing in a first-person game that is on screen
   * one hundred percent of the time, so it is the one animation that decides
   * whether a still frame looks alive or looks paused. Deliberately small —
   * the test is that you notice its ABSENCE, not its presence.
   *
   * `idlePeriodSeconds` is a breathing period; a resting adult is around four
   * seconds. The second component runs at the golden ratio of it so the two
   * never come back into phase and the motion has no visible loop.
   */
  idleSideMetres: number;
  idleUpMetres: number;
  idleYawDeg: number;
  idlePitchDeg: number;
  idlePeriodSeconds: number;
  /** How fast the idle fades in as you stop and out as you move, 1/s. */
  idleFadePerSec: number;
  /** Held breath while aiming. Not zero — a held breath is still a breath. */
  idleAdsMult: number;

  /**
   * The takeoff kick: what the gun does the instant you leave the ground.
   *
   * A one-shot impulse on the grounded→airborne edge, separate from the
   * continuous float below. The float alone is too gentle to register at the
   * moment of a jump — the interesting frame is the first one, where the legs
   * have pushed and the arms have not caught up yet.
   */
  jumpKickMetres: number;
  jumpKickPitchDeg: number;
  jumpKickDecayPerSec: number;
  /**
   * The mid-air float, as inertia against vertical velocity.
   *
   * One rule covering the whole arc, which is why there is no state machine
   * here and no "apex" anything: the gun LAGS the body. Accelerating upward it
   * hangs low, at the top of the arc it settles, and falling it rides high —
   * and the landing dip takes over from there. A pose keyed on "am I jumping"
   * would need blending at both ends and would still be wrong on a fall you
   * did not jump into.
   *
   * `airFloatMetres` is the displacement at `airFloatReferenceMps` of vertical
   * speed, so both numbers mean something on their own.
   */
  airFloatMetres: number;
  airFloatPitchDeg: number;
  airFloatReferenceMps: number;
  airFloatApproachPerSec: number;

  /**
   * Drop height that counts as a full-strength landing, metres.
   *
   * Honest units: the dip is normalised against the speed you reach falling
   * this far, so "2.5" means a drop of two and a half metres lands at full
   * strength rather than an unpicturable velocity threshold.
   */
  landingReferenceMetres: number;
  /** How far the gun dips on a full-strength landing, metres and degrees. */
  landingDipMetres: number;
  landingPitchDeg: number;
  landingDecayPerSec: number;
  /** Trauma added by a full-strength landing. Feeds the same shake as recoil. */
  landingTrauma: number;
  /**
   * How fast an IMPACT reaches full strength, 1/s. Landing and takeoff.
   *
   * These used to be step functions: touch down and the gun moved 13 cm in a
   * single frame. That reads as an impact for exactly the reason it is wrong —
   * it is a teleport that happens to be small, and at 30 fps it is a visible
   * pop rather than a hit.
   *
   * So an impulse has an ATTACK as well as a decay, and this is the attack. At
   * 55/s the half-life is 13 ms, which is under one frame at 60 Hz — sharp
   * enough that nothing is softened, continuous enough that no frame teleports.
   * The distinction worth keeping is that STATES ease and IMPACTS strike; this
   * is what lets an impact strike without also being a discontinuity.
   */
  impactAttackPerSec: number;

  // --- shake ---------------------------------------------------------------
  /**
   * Trauma added per shot.
   *
   * CLAUDE.md: "Camera shake is a trauma model: `shake = trauma²`, linear decay,
   * sources add. Never drive a sine directly." The square is what makes a small
   * trauma nearly invisible and a large one violent, and the linear decay is
   * what stops a long fight from being a permanent earthquake.
   */
  traumaPerShot: number;
  traumaPerHitTaken: number;
  traumaDecayPerSec: number;
  /** Maximum angular shake at trauma 1, degrees. */
  shakeMaxDeg: number;
  /** Maximum positional shake at trauma 1, metres. */
  shakeMaxOffset: number;
  /** Shake noise frequency, Hz. */
  shakeFrequency: number;

  // --- muzzle and tracers --------------------------------------------------
  /** Seconds the muzzle flash is visible. Two frames at 60fps is 0.033. */
  flashSeconds: number;
  /**
   * How wide the flash is, in METRES, seen from outside.
   *
   * Was `flashScale`, a multiplier on a 0.52 m quad — which is the shape
   * CLAUDE.md calls "a multiplier bolted onto a config value to make its units
   * work ... a hardcoded feel number wearing a disguise". A width is a width.
   */
  flashMetres: number;
  /**
   * And how wide it is when it is YOUR gun, in metres.
   *
   * A separate number, not a fraction, because the two are at wildly different
   * distances from the eye — the world flash is metres away and this one is
   * 55 cm, so what matters is the angle it subtends and only an explicit size
   * can control that. It was a bare `0.55` multiplier in the render loop and
   * the result was a flash covering ~60° of the screen: every shot whited out
   * the impact it had just caused, so all the work at the far end of the round
   * was invisible for the first 75 ms.
   */
  flashLocalMetres: number;
  /**
   * The muzzle flash as an actual LIGHT, and how far it reaches, in metres.
   *
   * M1 refused a light here — "a real light is a shadow-map update every time
   * anyone pulls a trigger, and at 680 RPM across 8 players that is 90 of them
   * a second". Two things changed. The gun now fires 3.7 rounds a second, and
   * this light casts NO SHADOWS, so it costs a few extra terms in the forward
   * pass and no render target at all.
   *
   * It matters more than it sounds: art-direction §6 wants "few lights, all
   * motivated", and a gun going off in a dark room is the most motivated light
   * source the game has. Without it the flash is a bright sticker in front of a
   * scene that does not know it happened.
   */
  muzzleLightIntensity: number;
  muzzleLightRangeMetres: number;
  /**
   * How far IN FRONT of the muzzle the light sits, metres.
   *
   * Not optional. A point light placed exactly at the muzzle is a few
   * centimetres from the viewmodel's own geometry, and inverse-square falloff
   * at that distance blows the gun to pure white on every shot while the room
   * beyond it barely moves — the light ends up illuminating the one object it
   * should be least interested in. Pushing it out past the barrel lights what
   * the player is shooting AT, which is the point.
   */
  muzzleLightOffsetMetres: number;
  /** Metres/sec a tracer travels. Real rounds are instant; tracers are legible. */
  tracerSpeed: number;
  tracerLength: number;
  tracerSeconds: number;
  /** Fraction of shots that draw a tracer. 1 is a laser show. */
  tracerFraction: number;
  /**
   * How far along the ray the visible streak BEGINS, metres.
   *
   * Measured from wherever the streak is drawn from, which for your own rounds
   * is the viewmodel muzzle and for everyone else's is the shooter.
   *
   * This used to be 3.5 m, and it was covering for a different bug. The local
   * streak was anchored at the EYE, so its first frames were a bar across the
   * middle of the screen — and starting it several metres out hid that, at the
   * cost of also hiding the near, wide part of every tracer, which is the only
   * part with any screen-space extent (`render/localMuzzle.ts`). Now that the
   * streak leaves the barrel, it only has to clear the gun.
   *
   * Short shots keep a proportional streak instead of losing it entirely; see
   * `useCombatFrame`.
   */
  tracerStartMetres: number;
  /**
   * How wide the tracer is across, in metres.
   *
   * A real 9 mm round is 9 mm. This is 13 cm, and that is not a mistake — at
   * 640x360 internal, art-direction §7's resolution, one pixel subtends 0.14°,
   * so a 9 mm streak 30 m away is 1/80th of a pixel and the dither eats it
   * whole. The number is "how thick does the streak READ", which is the honest
   * quantity for a thing whose entire job is legibility.
   *
   * Set at 6 cm first, which is about a pixel at 30 m and disappeared. The
   * evidence for the larger number is that the tracers were LIKED when the
   * billboard bug was accidentally scaling them by the camera distance — what
   * was wrong with them was that the width changed shot to shot, not that they
   * were fat. 13 cm is roughly 2 px at 30 m and 5 at 10 m.
   */
  tracerWidthMetres: number;
  // --- the discharge beam ---------------------------------------------------
  //
  // The ARC-90's continuous beam and the wind-up before it. Body numbers rather
  // than weapon numbers even though only one weapon uses them today: they
  // describe how a BEAM looks, and the second beam weapon should look like the
  // first one unless somebody decides otherwise.
  /**
   * Seconds a beam survives without a fresh sample.
   *
   * The whole of the dropped-packet defence, and the only number that decides
   * whether the beam flickers. Must be comfortably over one tick (33 ms) and
   * comfortably under the time a player would notice it trailing after the amp
   * died. 0.12 s is roughly three ticks.
   */
  beamHoldSeconds: number;
  /** How wide the core of the beam is, metres. Compare `tracerWidthMetres`. */
  beamCoreMetres: number;
  /**
   * How wide the soft outer sheath is, metres.
   *
   * A single quad reads as a strip of tape. Two — a hot narrow core inside a
   * dim wide sheath — is what makes it read as something with an atmosphere
   * around it, and it costs one extra instanced quad per beam.
   */
  beamGlowMetres: number;
  /**
   * Seconds of flare at the moment the beam catches, and how much wider it is.
   *
   * The discharge is the single most important frame the weapon has: three
   * quarters of a second of wind-up all pays off here. A beam that simply
   * appears at its steady width has thrown that away.
   */
  beamFlareSeconds: number;
  beamFlareMult: number;
  /**
   * How much of that flare the COLUMN takes, as its own multiplier.
   *
   * Separate from `beamFlareMult`, which is now the orbs' alone, because the
   * two are at wildly different distances from the eye and one number could
   * not be right for both: ×3.2 on a 1.35 m sheath is a 4.3 m wide quad 60 cm
   * from the shooter's face, and what that reads as is not a flare, it is the
   * frame going amber and a hard-edged wedge where the quad crosses the floor.
   * The flare belongs at the emitter — which is a billboard, and therefore
   * cannot intersect anything.
   */
  beamFlareWidthMult: number;
  /**
   * How narrow the column goes when you are looking straight down it, as a
   * fraction of its width.
   *
   * The one case a cylindrical billboard cannot serve, and the shooter is in it
   * permanently: their own beam runs from the viewmodel muzzle to the
   * crosshair, so it is always within a few degrees of the view axis. A quad
   * seen end-on has no length to spend its gradient over, so its cross-section
   * falloff compresses into a couple of pixels and the soft column becomes a
   * hard-edged wedge across the frame — which is exactly what "you can see it
   * is only a plate" is describing.
   *
   * So the width collapses as the view aligns with the axis, and the emitter
   * flare takes over. That is also what the effect should look like: a beam
   * pointed at you is a dot, not a curtain.
   */
  beamAxialNarrow: number;
  /** How hard the beam's own light drives the muzzle light, 0..1 of a shot. */
  beamLightMult: number;
  /**
   * How wide the glow where the beam MEETS something is, metres.
   *
   * A beam without one does not read as hitting anything — it reads as a
   * column that happens to stop, and where it stops is the one place the player
   * is actually looking. It is a level rather than an event for the same reason
   * the beam itself is (see `Beam` in effects.ts): the arrival is continuous,
   * and thirty overlapping accent quads a second would be a flicker and a
   * colour-budget failure at once.
   *
   * The impact BURST, debris and dust still fire at the contact point on their
   * own throttle. Those are the event; this is the standing light.
   */
  beamContactMetres: number;
  /** How much the contact glow breathes, 0..1, and how fast in Hz. */
  beamContactPulse: number;
  beamContactHz: number;
  /**
   * How wide the flare AT THE EMITTER is, metres, and how hard it breathes.
   *
   * The beam had a glow where it landed and nothing at all where it came from,
   * which is backwards for the local player: the far end of your own beam is a
   * point on the crosshair and the near end is the half metre of it you are
   * actually looking at. It is also what covers the seam — a column drawn as a
   * quad has a hard rectangular end at the muzzle, and it is unmissable when
   * you are sighting nearly along it (`render/localMuzzle.ts` makes the same
   * argument about tracers).
   */
  beamMuzzleMetres: number;
  beamMuzzlePulse: number;
  /**
   * How far down the beam the COLUMN starts, metres.
   *
   * The column is a quad and a quad has to begin somewhere. Beginning it at the
   * muzzle means beginning it inside the viewmodel, which is what "the laser is
   * attached to the muzzle" is describing — you can see the join, and the join
   * is a rectangle. Starting it clear of the barrel and letting the emitter
   * flare cover the gap is the same trick `tracerStartMetres` already plays for
   * exactly the same reason.
   */
  beamStartMetres: number;
  /**
   * The arcs — the discharge's particles. `docs/architecture.md` §23.
   *
   * Rate, life, length and width in honest units: arcs per second from each
   * end of the beam, seconds each one lives, and metres. The rate is per END,
   * so a live beam throws twice this many.
   */
  beamArcHz: number;
  beamArcSeconds: number;
  beamArcMetres: number;
  beamArcWidthMetres: number;

  // --- what a BURN does differently ------------------------------------------
  //
  // A beam does not chip a surface, it cooks it. Material changes an impact's
  // PROPORTIONS, never its palette (CLAUDE.md), so every one of these is a
  // multiplier on a number the bullet impact already has.
  /** The arrival flash is smaller: a beam arrives continuously, it does not crack. */
  burnBurstMult: number;
  /** More embers, thrown slower — material boiling off rather than shattering. */
  burnDebrisMult: number;
  burnDebrisSpeedMult: number;
  /** Smoke instead of dust: bigger, and it hangs around. */
  burnSmokeMult: number;
  burnSmokeSecondsMult: number;
  /** How much bigger the scorch mark is than a bullet chip. */
  burnDecalMult: number;

  // --- explosions ------------------------------------------------------------
  //
  // An explosion is a large impact with a shockwave on it — the shrapnel, the
  // flash and the smoke come out of the pools a rifle round already uses. What
  // is new is the FRONT, and its numbers are expressed PER METRE of blast
  // radius so a 2.8 m seeker and a 7.5 m barrel are the same effect at two
  // sizes rather than two effects that happen to look similar.
  /**
   * Metres per second the shockwave ring travels.
   *
   * A SPEED, not a duration, and that is what makes a barrel visibly bigger
   * than a seeker for free: the front takes as long as the radius divided by
   * this, so a wider blast takes longer to arrive without anyone writing that
   * down twice.
   */
  /**
   * Trauma an explosion adds AT ITS CENTRE, and how far past its own radius it
   * is still felt.
   *
   * `blastShakeReach` above 1 on purpose: the damage stops at the radius and
   * the noise does not. A grenade that goes off six metres away should be felt
   * and should not hurt, which is exactly the cue that teaches the radius.
   */
  blastTrauma: number;
  blastShakeReach: number;
  blastFrontSpeed: number;
  /** How wide the ring's own band is, as a fraction of the current radius. */
  blastFrontWidth: number;
  /** Peak opacity of the front. */
  blastFrontOpacity: number;
  /** Fireball width as a multiple of the blast radius. */
  blastFlashPerMetre: number;
  /**
   * The white-hot CORE of the flash, as a fraction of the fireball.
   *
   * Two quads, not one, for the reason the muzzle flash is a three-stop ramp
   * (art-direction §4): a single-value flash reads as a lamp switching on. A
   * small hard core inside a wide soft fireball reads as something detonating,
   * and it costs one instance out of a pool that is already there.
   */
  blastCoreFrac: number;
  /** Seconds the core lasts, as a fraction of the fireball's own life. */
  blastCoreSecondsFrac: number;
  /** Shrapnel per metre of radius, and how fast and how long it flies. */
  blastDebrisPerMetre: number;
  blastDebrisSpeed: number;
  blastDebrisSeconds: number;
  /**
   * SPARKS, on top of the shrapnel: more of them, faster, gone sooner.
   *
   * The same pool and a different population. Shrapnel is what the blast threw;
   * sparks are the blast itself coming apart, and the difference between the
   * two is entirely speed and lifetime. One population reads as gravel.
   */
  blastSparkPerMetre: number;
  blastSparkSpeed: number;
  blastSparkSeconds: number;
  /** The column left behind: size per metre of radius, and how long it hangs. */
  blastSmokePerMetre: number;
  blastSmokeSeconds: number;
  /**
   * How many puffs the column is made of, and how far up it reaches.
   *
   * One puff is a disc. A blast leaves a COLUMN — the fireball's own smoke
   * rising off it — and the cheapest honest version of that is a handful of
   * puffs stacked up the vertical, each one bigger, slower and later than the
   * one below. Still the dust pool, still no new mesh.
   */
  blastSmokePuffs: number;
  blastSmokeRisePerMetre: number;

  // --- smoke -----------------------------------------------------------------
  /** Seconds a smoke cloud lasts. */
  smokeSeconds: number;
  /**
   * Puffs a cloud emits per second, and how long each one lives.
   *
   * A RATE and a LIFETIME rather than a fixed count, because a cloud is drawn
   * out of the dust pool now (see `MAX_DUST`) and dust is an emitter. Density
   * is the product of the two, which also means a cloud thickens as it fills
   * and thins as it dies without either phase being written down.
   */
  smokePuffHz: number;
  smokePuffSeconds: number;
  /** Seconds the cloud takes to reach full size. */
  smokeGrowSeconds: number;
  /** How big each puff is, as a fraction of the cloud radius. */
  smokePuffFrac: number;
  /** Metres per second the cloud drifts upward. Smoke rises; a sphere does not. */
  smokeRiseMps: number;
  /**
   * Peak opacity of a smoke puff, and the last fraction of its life spent
   * fading.
   *
   * A smoke grenade's entire function is that you cannot see through it, and
   * it shared the impact dust's `life²` curve — a quarter opacity at the
   * halfway point — so the cloud was a grey tint over a room everybody could
   * still shoot across. It holds at `smokePuffOpacity` and fades over the last
   * `smokeFadeFrac` of each puff's life. See `Dust.smoke`.
   */
  smokePuffOpacity: number;
  smokeFadeFrac: number;

  // --- the mine's tripwire ---------------------------------------------------
  //
  // Its own numbers, and its own two meshes, because it is NOT the ARC-90's
  // beam. Reusing the discharge pool put a 1.35 m amber column across the room
  // out of a 16 cm canister — the same object that kills six people through a
  // wall, drawn by a trap. A tripwire is a thin bright line you have to be
  // looking for, and the whole of its job is to be *nearly* missable.
  //
  // The hue is `ACCENT.bloodFresh`. It is not a sixth colour — see the note in
  // `Combat.tsx` — but it is a REUSE of the blood stop, which is a call worth
  // knowing about.
  /** How thick the wire is drawn, metres. Not `mine.beamRadiusM`: that number
   *  is how thick the wire IS, in the sim, and a trap you can see the exact
   *  hitbox of is a trap with no tension in it. */
  wireWidthMetres: number;
  wireOpacity: number;
  /** The lamp on the mine itself, and the dot where the wire lands. */
  wireEmitterMetres: number;
  wireEndMetres: number;
  /** The emitter's blink: depth of the pulse and how fast it runs. */
  wirePulse: number;
  wirePulseHz: number;

  // --- swarm seekers ---------------------------------------------------------
  //
  // A seeker is 15 cm across at 9 m/s against a 320×180 internal target, which
  // is between one and two pixels. The TRAIL is what makes it a thing you can
  // track, and the dome it draws in the air is what makes the weapon readable
  // at all — six invisible dots is not a cordon, it is a surprise.
  /** Motor sparks per second per seeker. A clock, with the remainder carried. */
  seekerTrailHz: number;
  seekerTrailSeconds: number;
  seekerTrailSize: number;
  /** How fast the sparks are thrown BACKWARD, m/s, relative to the seeker. */
  seekerTrailSpeed: number;
  /** Exhaust puffs per second, and how long each hangs. Thinner than the
   *  sparks on purpose: a seeker leaves a wisp, not a smoke screen. */
  seekerPuffHz: number;
  seekerPuffSeconds: number;
  seekerPuffSize: number;
  /**
   * How much harder a HUNTING seeker burns — rate, speed and size together.
   *
   * A seeker holding the dome and a seeker that has decided about you are the
   * same 15 cm sphere, and only the second one is a reason to move. Everything
   * about the trail scales by one number so the difference reads at a glance
   * rather than needing to be looked for. `THROWABLE_STATE.Hunting`.
   */
  seekerHuntBurn: number;
  /** Metres across the lamp on a device. The one thing that says it is live. */
  deviceLampMetres: number;
  /**
   * Blinks per second at the START of a fuse and at its END.
   *
   * A fixed blink says "this is a device"; an ACCELERATING one says how long
   * you have, which is the only thing anybody wants to know about a live
   * grenade. Interpolated on the client's own estimate of the device's age —
   * see `deviceAge` in `useGameFrame` for what that estimate is worth.
   */
  deviceBlinkStartHz: number;
  deviceBlinkEndHz: number;
  /** Tumble rate in flight, turns per second, for a thrown body. */
  deviceTumbleHz: number;
  /** Rate a mine spins about its own normal while it arms. */
  mineDeployHz: number;
  /** Puffs a second a spent smoke canister vents from its own vents. */
  ventPuffHz: number;
  ventPuffSize: number;
  ventPuffSeconds: number;
  /**
   * Metres across the charge orb gets at full charge.
   *
   * Where it SITS is not a slider: it is the muzzle, derived from the weapon's
   * own viewmodel pose. It used to be `chargeOffsetMetres` in front of the eye,
   * which is a number that cannot be right for two guns at once — 0.75 m put
   * the ARC-90's amp half a metre behind its own barrel.
   */
  chargeMetres: number;
  /**
   * The wind-up, as three things rather than one growing blob.
   *
   * One quad scaled by `amount²` was what the charge was, and it reads as a
   * light being turned up — which is the opposite of the intended claim. What
   * an amp filling looks like is energy arriving from somewhere: a ring
   * CLOSING IN (`chargeRingMetres`, its radius at zero charge, contracting to
   * nothing at full), filaments running inward at a rate that climbs with the
   * charge (`chargeArcPeak`, arcs per second at full), and a core that is small
   * and very bright rather than large and soft.
   *
   * `chargeSpinHz` turns the ring. A ring that only shrinks reads as a decal
   * being scaled; one that also rotates reads as a mechanism.
   */
  chargeRingMetres: number;
  chargeRingWidth: number;
  chargeSpinHz: number;
  chargeArcPeak: number;
  /** How hard the orb flickers, and how fast, at full charge. */
  chargeFlicker: number;
  chargeFlickerHz: number;
  /**
   * How much the charge pulls the FOV IN, degrees, at full charge.
   *
   * The opposite sign to `fovPunchDeg`, and deliberately: a shot pushes the
   * field out because something violent just happened, and the wind-up pulls it
   * in because something violent is ABOUT to. Between them the ARC-90's whole
   * event is legible with the sound off.
   */
  chargeFovDeg: number;
  /** Trauma at full charge — a low rumble that builds. Not per-tick; a level. */
  chargeTrauma: number;

  /** Seconds the decal a round leaves stays on the wall. */
  impactSeconds: number;
  /** How wide the chip is, metres. A 9mm crater in concrete is a few cm. */
  impactDecalMetres: number;

  // --- impacts --------------------------------------------------------------
  //
  // An impact is four effects: a burst, debris, dust, and the decal above.
  // See `game/effects.ts`. The numbers below are what separates "a round hit
  // that wall" from the single flat quad this used to be.
  /** Seconds the impact flash lives. Shorter than the muzzle flash. */
  impactBurstSeconds: number;
  /** Metres across at spawn. It shrinks over its life, like the muzzle flash. */
  impactBurstScale: number;
  /** Material multipliers on that size. Metal sparks bright, flesh does not. */
  impactBurstMetalMult: number;
  impactBurstFleshMult: number;
  /** Pieces of debris per impact, before the material multiplier. */
  impactDebrisCount: number;
  impactDebrisMetalMult: number;
  /** Metres/sec each piece leaves at, before its own 0.45-1.0 variation. */
  impactDebrisSpeed: number;
  /**
   * How wide the cone is, 0..1, where 1 is the full hemisphere around the
   * surface normal and 0 is straight back along it.
   */
  impactDebrisSpread: number;
  /** Metres/sec^2. Real gravity is 9.81; sparks read better a little heavier. */
  impactDebrisGravity: number;
  /** Air drag, 1/s. What stops a spark travelling in a clean parabola. */
  impactDebrisDragPerSec: number;
  impactDebrisSeconds: number;
  /** Metres, the long axis of one piece before it is stretched by velocity. */
  impactDebrisSize: number;
  /**
   * How far a piece is smeared along its own velocity, in SECONDS of travel.
   *
   * The cheap version of motion blur, and the reason a spark reads as moving
   * rather than as a dot that teleports. Seconds rather than a multiplier
   * because it then means something: at 0.02 a piece is drawn as the distance
   * it covers in 20 ms, so fast debris streaks and slow debris does not, for
   * free.
   */
  impactDebrisStretchSeconds: number;
  /** Seconds the dust cloud lives, and how big it gets. */
  impactDustSeconds: number;
  impactDustScale: number;
  /** How much it expands over its life, as a multiple of the spawn size. */
  impactDustGrowth: number;
  /** Peak opacity. Dust is dim — it is depth, not an event. */
  impactDustOpacity: number;
  /** Metal makes little dust. */
  impactDustMetalMult: number;
  /**
   * Blood, which is the one impact effect allowed a hue.
   *
   * art-direction §4 is explicit that it is 1.13:1 against a mid-grey wall and
   * therefore "sold by motion", never by colour, and never the only channel for
   * "you hit someone". These numbers control the motion.
   */
  bloodSprayCountMult: number;
  bloodSpraySpeed: number;
  bloodSpraySpread: number;
  bloodSpraySeconds: number;
  bloodSpraySize: number;

  // --- feedback ------------------------------------------------------------
  hitmarkerSeconds: number;
  killmarkerSeconds: number;
  damageIndicatorSeconds: number;
  /** Seconds of red vignette after taking damage. */
  hurtFlashSeconds: number;

  // --- health legibility ----------------------------------------------------
  /**
   * Fractions of maximum health at which the HUD changes state.
   *
   * Two thresholds, not one, because "hurt" and "one more round kills you" are
   * different decisions: the first says take cover soon, the second says do not
   * peek. art-direction §9 puts health on a SHAPE, and §2 rules out doing this
   * with shadow detail — so what changes across these is stroke weight, segment
   * count and pulse rate, with luminance supporting rather than carrying.
   */
  lowHealthFrac: number;
  criticalHealthFrac: number;
  /** Pulse rate of the low-health edge, Hz, at each threshold. */
  lowHealthPulseHz: number;
  criticalHealthPulseHz: number;
  /** Peak opacity of the low-health edge. Kept small — it must not blind you. */
  lowHealthEdge: number;

  // --- aim ------------------------------------------------------------------
  /** Mouse sensitivity multiplier while ADS. */
  adsSensitivityMult: number;
  /** Camera FOV, degrees, hip and ADS. */
  fovHip: number;
  fovAds: number;
  /** Degrees/sec the FOV moves between them. */
  fovLerpPerSec: number;
  /**
   * Degrees of FOV the shot punches outward, and how fast it comes back.
   *
   * The cue nothing else provides. Kick moves the aim, shake moves the frame,
   * the flash lights it — but a momentary widening of the field is the one that
   * reads as PRESSURE, because it is what a real lens does when something
   * violent happens in front of it. It is also the difference between a gun
   * that is loud and a gun that is heavy.
   *
   * Applied on top of the hip/ADS target rather than by moving that target, so
   * it decays to whatever the player is currently doing instead of fighting
   * the ADS lerp.
   */
  fovPunchDeg: number;
  fovPunchReturnPerSec: number;
}

/** The sim numbers, mirrored so the lab can show and export them. */
export interface SimFeel {
  rpm: number;
  damage: number;
  magazine: number;
  reloadTacticalTicks: number;
  reloadEmptyTicks: number;
  adsTicks: number;
  coneHipDeg: number;
  coneAdsDeg: number;
  bloomPerShotDeg: number;
  bloomDecayDegPerSec: number;
  sprayResetTicks: number;
}

export interface FeelStore {
  view: ViewFeel;
  sim: SimFeel;
  /** True only in the offline feel lab. See the header. */
  simEditable: boolean;
}

/**
 * The half of `ViewFeel` that BELONGS TO THE GUN.
 *
 * Split out from the body's half — rather than left as one function — because
 * with five weapons the split stops being documentation and starts being code
 * that runs: every swap calls `applyWeaponFeel`, which assigns exactly these
 * keys and leaves everything else alone. A number in the wrong half is now a
 * visible bug (a player's gait changing when they swap, or a railgun that kicks
 * like a pistol) rather than a comment nobody checks.
 *
 * The boundary is `ViewmodelPoseConfig`'s, and the argument for where it sits
 * is written out there.
 */
function weaponView(cfg: WeaponConfig): Partial<ViewFeel> {
  const cam = cfg.recoil.camera;
  const vm = cfg.recoil.viewmodel;
  const vp = cfg.viewmodel;
  return {
    camKickPitch: cam.kick / DEG,
    camKickYaw: cam.kickYaw / DEG,
    camReturnFrac: cam.returnFrac,
    camRisePerSec: cam.risePerSec / DEG,
    camReturnPerSec: cam.returnPerSec / DEG,
    camRecentrePerSec: cam.recentrePerSec / DEG,

    vmKickBack: vm.kickBack,
    vmKickUp: vm.kickUp,
    vmKickRotDeg: vm.kickRotDeg / DEG,
    vmRisePerSec: vm.risePerSec,
    vmReturnPerSec: vm.returnPerSec,

    vmSwayPerRadPerSec: vp.swayPerRadPerSec,
    vmSwayMax: vp.swayMax,
    vmSwayReturnPerSec: vp.swayReturnPerSec,
    vmSwayYawDeg: vp.swayYaw / DEG,
    vmSwayRollDeg: vp.swayRoll / DEG,
    vmRestX: vp.restX,
    vmRestY: vp.restY,
    vmRestZ: vp.restZ,
    vmModelLengthMetres: vp.lengthMetres,
    vmModelYawDeg: vp.yaw / DEG,
    vmModelPitchDeg: vp.pitch / DEG,
    vmModelRollDeg: vp.roll / DEG,

    reloadDipMetres: vp.reloadDipMetres,
    reloadPullMetres: vp.reloadPullMetres,
    reloadRollDeg: vp.reloadRoll / DEG,
    reloadPitchDeg: vp.reloadPitch / DEG,
    reloadDownFrac: vp.reloadDownFrac,
    reloadHoldFrac: vp.reloadHoldFrac,

    traumaPerShot: cfg.recoil.traumaPerShot,
  };
}

function viewFromWeapon(cfg: WeaponConfig): ViewFeel {
  const cam = cfg.recoil.camera;
  const vm = cfg.recoil.viewmodel;
  const vp = cfg.viewmodel;
  return {
    camKickPitch: cam.kick / DEG,
    camKickYaw: cam.kickYaw / DEG,
    camReturnFrac: cam.returnFrac,
    camRisePerSec: cam.risePerSec / DEG,
    camReturnPerSec: cam.returnPerSec / DEG,
    camRecentrePerSec: cam.recentrePerSec / DEG,

    vmKickBack: vm.kickBack,
    vmKickUp: vm.kickUp,
    vmKickRotDeg: vm.kickRotDeg / DEG,
    vmRisePerSec: vm.risePerSec,
    vmReturnPerSec: vm.returnPerSec,
    // ── weapon-owned, read from the weapon ────────────────────────────────
    // See `ViewmodelPoseConfig` in shared/config/content.ts for where the line
    // between "the gun's numbers" and "the body's numbers" is drawn and why.
    // Equipping a different weapon re-runs this function, so a rifle brings its
    // own rest pose, length, sway and reload without a line of client code.
    vmSwayPerRadPerSec: vp.swayPerRadPerSec,
    vmSwayMax: vp.swayMax,
    vmSwayReturnPerSec: vp.swayReturnPerSec,
    vmSwayYawDeg: vp.swayYaw / DEG,
    vmSwayRollDeg: vp.swayRoll / DEG,
    vmRestX: vp.restX,
    vmRestY: vp.restY,
    vmRestZ: vp.restZ,
    vmModelLengthMetres: vp.lengthMetres,
    vmModelYawDeg: vp.yaw / DEG,
    vmModelPitchDeg: vp.pitch / DEG,
    vmModelRollDeg: vp.roll / DEG,

    reloadDipMetres: vp.reloadDipMetres,
    reloadPullMetres: vp.reloadPullMetres,
    reloadRollDeg: vp.reloadRoll / DEG,
    reloadPitchDeg: vp.reloadPitch / DEG,
    reloadDownFrac: vp.reloadDownFrac,
    reloadHoldFrac: vp.reloadHoldFrac,

    healDipMetres: 0.3,
    healRollDeg: 46,
    healSettleFrac: 0.22,

    bobCycleMetres: 4.6,
    bobSideMetres: 0.022,
    bobUpMetres: 0.016,
    bobSprintMult: 1.7,
    bobCrouchMult: 0.55,
    bobAdsMult: 0.18,
    strideBlendPerSec: 9,
    leanSideMetres: 0.03,
    leanRollDeg: 4.5,
    leanYawDeg: 2.2,
    leanForwardMetres: 0.022,
    leanApproachPerSec: 7,
    idleSideMetres: 0.0075,
    idleUpMetres: 0.006,
    idleYawDeg: 0.55,
    idlePitchDeg: 0.4,
    idlePeriodSeconds: 4,
    idleFadePerSec: 2.2,
    idleAdsMult: 0.35,

    jumpKickMetres: 0.075,
    jumpKickPitchDeg: 6.5,
    jumpKickDecayPerSec: 5.5,
    airFloatMetres: 0.055,
    airFloatPitchDeg: 5,
    airFloatReferenceMps: 6,
    airFloatApproachPerSec: 6,

    landingReferenceMetres: 2.5,
    landingDipMetres: 0.13,
    landingPitchDeg: 9,
    landingDecayPerSec: 3.4,
    landingTrauma: 0.5,
    impactAttackPerSec: 55,

    traumaPerShot: cfg.recoil.traumaPerShot,
    traumaPerHitTaken: 0.45,
    traumaDecayPerSec: 2.2,
    shakeMaxDeg: 3.4,
    shakeMaxOffset: 0.075,
    shakeFrequency: 11,

    flashSeconds: 0.075,
    flashMetres: 1.2,
    flashLocalMetres: 0.34,
    muzzleLightIntensity: 12,
    muzzleLightRangeMetres: 18,
    muzzleLightOffsetMetres: 1.1,
    tracerSpeed: 260,
    tracerLength: 9,
    tracerSeconds: 0.42,
    // Every shot, now that the gun fires 3.7 rounds a second rather than 11.
    // The fraction existed because a tracer per round at 680 RPM is eleven
    // accent-coloured lines a second per shooter, which is a laser show and a
    // colour-budget problem. At this cadence it is neither.
    tracerFraction: 1,
    tracerStartMetres: 0.5,
    tracerWidthMetres: 0.13,

    beamHoldSeconds: 0.12,
    // Four times a tracer. A tracer is a round in flight and wants to be
    // legible; this is a column of plasma and wants to be the widest thing in
    // the frame apart from the room.
    beamCoreMetres: 0.62,
    beamGlowMetres: 1.35,
    beamFlareSeconds: 0.13,
    beamFlareMult: 3.2,
    beamFlareWidthMult: 1.5,
    beamAxialNarrow: 0.45,
    beamLightMult: 0.55,
    beamContactMetres: 1.5,
    beamContactPulse: 0.22,
    beamContactHz: 11,
    beamMuzzleMetres: 0.62,
    beamMuzzlePulse: 0.3,
    beamStartMetres: 0.22,
    beamArcHz: 34,
    beamArcSeconds: 0.09,
    beamArcMetres: 0.6,
    beamArcWidthMetres: 0.075,
    burnBurstMult: 0.55,
    burnDebrisMult: 1.6,
    burnDebrisSpeedMult: 0.5,
    burnSmokeMult: 1.7,
    burnSmokeSecondsMult: 1.6,
    burnDecalMult: 1.9,

    blastTrauma: 1.1,
    blastShakeReach: 2.2,
    // 24 m/s, so a 6.5 m frag's front takes 0.27 s to arrive and a 7.5 m
    // barrel's 0.31 s. At the 34 it started at, the whole travel was 0.19 s —
    // which is eleven frames at 60 fps and reads as a flash rather than as a
    // wave, and the wave is the only part that says how big the thing was.
    blastFrontSpeed: 24,
    blastFrontWidth: 0.42,
    blastFrontOpacity: 0.8,
    blastFlashPerMetre: 1.6,
    blastCoreFrac: 0.42,
    blastCoreSecondsFrac: 0.45,
    blastDebrisPerMetre: 9,
    blastDebrisSpeed: 19,
    blastDebrisSeconds: 1,
    blastSparkPerMetre: 16,
    blastSparkSpeed: 42,
    blastSparkSeconds: 0.34,
    blastSmokePerMetre: 1.5,
    blastSmokeSeconds: 3.2,
    blastSmokePuffs: 5,
    blastSmokeRisePerMetre: 0.55,

    // 18 cm, and it is a RESOLUTION number rather than a taste one. MEASURED in
    // a browser at the range station, counting the wire's own pixels in the
    // frame: 3.5 cm gave 64, 9 cm gave 64, 15 cm gave 2192 and 24 cm gave 2432.
    // That is not a curve, it is a THRESHOLD — below about 12 cm the wire is
    // sub-pixel against the internal target for its whole length and renders as
    // nothing at all, with the emitter lamp the only tell that a mine is there.
    // §27.3 found the same cliff on the ARC-90 at 0.38 m and drew the same
    // conclusion: narrower is not subtler, it is absent. 18 is above the
    // threshold with margin and still thin enough to read as a wire rather than
    // as the beam it is deliberately not.
    wireWidthMetres: 0.18,
    wireOpacity: 1,
    wireEmitterMetres: 0.2,
    wireEndMetres: 0.13,
    wirePulse: 0.35,
    wirePulseHz: 1.6,

    seekerTrailHz: 42,
    seekerTrailSeconds: 0.3,
    seekerTrailSize: 0.055,
    seekerTrailSpeed: 2.2,
    // Thin, and MEASURED against what it does to the frame rather than chosen.
    // At 9 Hz × 0.9 s × 0.22 m across seven seekers the exhaust closed up into
    // a solid bowl — it drew the dome, which is the point, but it drew it as a
    // smoke SCREEN, and blocking sight is the VL-9's job and not this weapon's.
    // Six puffs a second at 13 cm still traces the shell and leaves it as a
    // thing you can see through and decide about.
    seekerPuffHz: 6,
    seekerPuffSeconds: 0.55,
    seekerPuffSize: 0.13,
    seekerHuntBurn: 2.4,

    deviceLampMetres: 0.055,
    deviceBlinkStartHz: 1.6,
    deviceBlinkEndHz: 11,
    deviceTumbleHz: 2.2,
    mineDeployHz: 1.4,
    ventPuffHz: 14,
    ventPuffSize: 0.35,
    ventPuffSeconds: 1.1,

    smokeSeconds: 16,
    // 32 Hz × 3.4 s is ~109 puffs alive, plus ~15 from the canister venting,
    // against a `MAX_DUST` of 220 that impacts also draw from.
    //
    // This number is a TRADE and it has only been judged under a software
    // rasteriser, so it is flagged rather than settled. The first opaque pass
    // was 40 Hz, which put ~150 in the pool and left one grenade owning most of
    // it; 26 Hz with bigger puffs freed the pool and went visibly thinner,
    // because a wider puff of the same soft falloff covers more area at lower
    // density. Every one of these is a large alpha-blended billboard, so this
    // is the one effect in the game where OVERDRAW is the cost that matters
    // rather than instance count — and nobody has measured it on a real GPU at
    // 1440p yet. Check the perf HUD before raising it.
    smokePuffHz: 32,
    smokePuffSeconds: 3.4,
    smokeGrowSeconds: 0.8,
    smokePuffFrac: 0.72,
    smokeRiseMps: 0.12,
    smokePuffOpacity: 0.92,
    smokeFadeFrac: 0.35,
    chargeMetres: 0.3,
    chargeRingMetres: 1.1,
    chargeRingWidth: 0.55,
    chargeSpinHz: 0.7,
    chargeArcPeak: 30,
    chargeFlicker: 0.28,
    chargeFlickerHz: 17,
    chargeFovDeg: 7,
    chargeTrauma: 0.28,
    // The decal outlives the event by an order of magnitude, which is the
    // point: 0.55 s was short enough that a wall never accumulated evidence
    // that anyone had been shooting at it.
    impactSeconds: 6,
    impactDecalMetres: 0.13,

    // Tuned against real frames, not by eye in a vacuum. The first pass at
    // these was half this size and read as dust motes at two metres — the
    // mechanism was right and the numbers were timid, which is exactly the
    // failure mode a slider is for.
    impactBurstSeconds: 0.075,
    impactBurstScale: 0.9,
    impactBurstMetalMult: 1.35,
    impactBurstFleshMult: 0.5,
    impactDebrisCount: 12,
    impactDebrisMetalMult: 1.8,
    impactDebrisSpeed: 9,
    impactDebrisSpread: 0.72,
    // Heavier than real gravity. Debris on a 0.5 s life barely falls under
    // 9.81, and the arc is most of what says "these are pieces of something".
    impactDebrisGravity: 22,
    impactDebrisDragPerSec: 2.6,
    impactDebrisSeconds: 0.5,
    impactDebrisSize: 0.075,
    impactDebrisStretchSeconds: 0.035,
    impactDustSeconds: 0.85,
    impactDustScale: 0.5,
    impactDustGrowth: 4,
    impactDustOpacity: 0.5,
    impactDustMetalMult: 0.35,
    bloodSprayCountMult: 1.7,
    bloodSpraySpeed: 4.2,
    bloodSpraySpread: 0.85,
    bloodSpraySeconds: 0.42,
    bloodSpraySize: 0.055,

    hitmarkerSeconds: 0.18,
    killmarkerSeconds: 0.45,
    damageIndicatorSeconds: 1.2,
    hurtFlashSeconds: 0.35,

    lowHealthFrac: 0.4,
    criticalHealthFrac: 0.16,
    lowHealthPulseHz: 1.1,
    criticalHealthPulseHz: 2.6,
    lowHealthEdge: 0.42,

    adsSensitivityMult: 0.62,
    fovHip: 90,
    fovAds: 62,
    fovLerpPerSec: 420,
    fovPunchDeg: 4.2,
    fovPunchReturnPerSec: 9,
  };
}

function simFromWeapon(cfg: WeaponConfig): SimFeel {
  return {
    rpm: cfg.rpm,
    damage: cfg.damage,
    magazine: cfg.magazine,
    reloadTacticalTicks: cfg.reloadTacticalTicks,
    reloadEmptyTicks: cfg.reloadEmptyTicks,
    adsTicks: cfg.adsTicks,
    coneHipDeg: cfg.cone.hipBase / DEG,
    coneAdsDeg: cfg.cone.adsBase / DEG,
    bloomPerShotDeg: cfg.cone.bloomPerShot / DEG,
    bloomDecayDegPerSec: cfg.cone.decayPerSec / DEG,
    sprayResetTicks: cfg.sprayResetTicks,
  };
}

/**
 * The weapon the store is currently describing.
 *
 * Held so `resetFeel` reverts to the gun in the player's hands rather than to
 * whichever one happened to be the default — a revert button that put the
 * railgun's numbers on the SMG would be worse than no revert button.
 */
let currentWeapon: WeaponConfig = DEFAULT_PRIMARY;

/**
 * The live store. Mutated in place — never replaced — so every system that
 * captured a reference at startup sees changes without a subscription.
 */
export const feel: FeelStore = {
  view: viewFromWeapon(DEFAULT_PRIMARY),
  sim: simFromWeapon(DEFAULT_PRIMARY),
  simEditable: false,
};

/**
 * Rebind the weapon-owned half of the store. Called on every swap.
 *
 * Only the weapon's half: the body's numbers — bob, lean, jump, landing,
 * breathing, shake limits, impact particles — are deliberately untouched, so a
 * player's gait does not change when they change guns. That is the whole point
 * of `weaponView` being a separate function.
 *
 * Idempotent and cheap, but not free, so the caller only fires it on an actual
 * change (`Prediction.onLoadoutChanged`), never per frame.
 */
export function applyWeaponFeel(cfg: WeaponConfig): void {
  currentWeapon = cfg;
  Object.assign(feel.view, weaponView(cfg));
  Object.assign(feel.sim, simFromWeapon(cfg));
}

/** What the feel lab is currently describing. */
export function feelWeapon(): WeaponConfig {
  return currentWeapon;
}

/** Reset to what the weapon JSON says. The lab's "revert" button. */
export function resetFeel(): void {
  Object.assign(feel.view, viewFromWeapon(currentWeapon));
  Object.assign(feel.sim, simFromWeapon(currentWeapon));
}

/**
 * Serialise the current values back into the shape of the weapon JSON.
 *
 * The feel lab's whole point is that the numbers it produces end up in
 * `shared/config/weapons/vk9.json`, not in someone's notes. This is the
 * copy-paste bridge until there is a tool that writes the file directly.
 */
export function exportFeelJson(): string {
  const v = feel.view;
  const s = feel.sim;
  return JSON.stringify(
    {
      // Which file to paste this into. With one weapon that was obvious; with
      // five, a block of numbers with no name on it is a block of numbers that
      // ends up in the wrong gun.
      "//": `packages/shared/src/config/weapons/${currentWeapon.key}.json`,
      rpm: s.rpm,
      magazine: s.magazine,
      damage: { base: s.damage },
      reloadTicks: { tactical: s.reloadTacticalTicks, empty: s.reloadEmptyTicks },
      adsTicks: s.adsTicks,
      sprayResetTicks: s.sprayResetTicks,
      cone: {
        hipBase: round(s.coneHipDeg),
        adsBase: round(s.coneAdsDeg),
        bloomPerShot: round(s.bloomPerShotDeg),
        decayPerSec: round(s.bloomDecayDegPerSec),
      },
      recoil: {
        camera: {
          kick: round(v.camKickPitch),
          kickYaw: round(v.camKickYaw),
          returnFrac: round(v.camReturnFrac),
          risePerSec: round(v.camRisePerSec),
          returnPerSec: round(v.camReturnPerSec),
          recentrePerSec: round(v.camRecentrePerSec),
        },
        viewmodel: {
          kickBack: round(v.vmKickBack),
          kickUp: round(v.vmKickUp),
          kickRotDeg: round(v.vmKickRotDeg),
          risePerSec: round(v.vmRisePerSec),
          returnPerSec: round(v.vmReturnPerSec),
        },
        traumaPerShot: round(v.traumaPerShot),
      },
    },
    null,
    2,
  );
}

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}
