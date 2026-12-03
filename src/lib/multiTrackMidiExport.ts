import {
  PPQ,
  TICKS_PER_BAR,
  TRACK_CHANNELS,
  type ExportTarget,
  type MidiControlChangeEvent,
  type PartId,
  type SongConfig,
} from '../types/song';
import type { BandState, ResolvedNote } from '../types/track';
import {
  resolveVocalVoiceProfile,
  sanitizeTrackNotes,
} from '../engines/musicCore';
import {
  adaptNotesForExportTarget,
  toGeneratedVocalNotes,
  type GeneratedVocalNote,
  type PitchBendEvent,
} from '../engines/vocalEngine';
import {
  buildMidiFile,
  buildMTrk,
  createControlChangeEvent,
  createKeySignatureEvent,
  createMarkerEvent,
  createNoteOffEvent,
  createNoteOnEvent,
  createPitchBendEvent,
  createPitchBendSensitivityRpnEvents,
  createProgramChangeEvent,
  createTempoEvent,
  createTimeSignatureEvent,
  createTrackNameEvent,
  isAsciiString,
  keyToSharpsFlats,
  type MidiTrackEvent,
} from './midiWriter';
import { countTotalActiveNotes, selectSongTracks } from './noteSelector';

export interface MidiExportTrackSpec {
  name: string;
  channel: number;
  program?: number;
  keySignature?: { sf: number; mi: 0 | 1 };
  rpnBendRangeSemitones?: 2 | 4;
  pitchBends?: PitchBendEvent[];
  controlChanges?: MidiControlChangeEvent[];
  sanitizeOverlap?: boolean;
  notes: Array<{
    pitch: number;
    velocity: number;
    startTick: number;
    durationTicks: number;
  }>;
}

export type ExportPartId = PartId | 'vocalHarmony';

export type IncludedExportParts =
  | ReadonlySet<ExportPartId>
  | Partial<Record<ExportPartId, boolean>>;

export interface MultiTrackMidiExportOptions {
  exportTarget?: ExportTarget;
  includedParts?: IncludedExportParts;
}

const ALL_EXPORT_PARTS: readonly ExportPartId[] = [
  'drums',
  'bass',
  'vocal',
  'vocalHarmony',
  'keyboard',
  'pad',
];

export function resolveIncludedExportParts(
  includedParts?: IncludedExportParts
): Record<ExportPartId, boolean> {
  if (!includedParts) {
    return {
      drums: true,
      bass: true,
      vocal: true,
      vocalHarmony: true,
      keyboard: true,
      pad: true,
    };
  }
  if (includedParts instanceof Set) {
    return {
      drums: includedParts.has('drums'),
      bass: includedParts.has('bass'),
      vocal: includedParts.has('vocal'),
      vocalHarmony: includedParts.has('vocalHarmony'),
      keyboard: includedParts.has('keyboard'),
      pad: includedParts.has('pad'),
    };
  }
  const map = includedParts as Partial<Record<ExportPartId, boolean>>;
  return {
    drums: map.drums ?? false,
    bass: map.bass ?? false,
    vocal: map.vocal ?? false,
    vocalHarmony: map.vocalHarmony ?? Boolean(map.vocal),
    keyboard: map.keyboard ?? false,
    pad: map.pad ?? false,
  };
}

export function hasAnyIncludedExportPart(
  includedParts?: IncludedExportParts
): boolean {
  const resolved = resolveIncludedExportParts(includedParts);
  return ALL_EXPORT_PARTS.some((p) => resolved[p]);
}

function clampHarmonyPitchToVoiceRange(
  pitch: number,
  minMidi: number,
  maxMidi: number
): number {
  let shifted = Math.round(pitch);
  while (shifted < minMidi) shifted += 12;
  while (shifted > maxMidi) shifted -= 12;
  return Math.max(minMidi, Math.min(maxMidi, shifted));
}

function enforceMonophonicHarmonyNotes<
  T extends { pitch: number; velocity: number; startTick: number; durationTicks: number },
>(notes: readonly T[]): T[] {
  const sorted = [...notes]
    .map((n) => ({
      ...n,
      startTick: Math.max(0, Math.round(n.startTick)),
      durationTicks: Math.max(1, Math.round(n.durationTicks)),
    }))
    .sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);

  const deduped: T[] = [];
  for (const n of sorted) {
    if (
      deduped.length > 0 &&
      deduped[deduped.length - 1].startTick === n.startTick
    ) {
      continue;
    }
    deduped.push(n);
  }
  for (let i = 0; i + 1 < deduped.length; i++) {
    const maxDur = Math.max(1, deduped[i + 1].startTick - deduped[i].startTick);
    deduped[i].durationTicks = Math.min(deduped[i].durationTicks, maxDur);
  }
  return deduped;
}

const VOISONA_GRID_TICKS = 60;

/**
 * Quantizes accompaniment guide notes to strict 60-tick (1/32 note) boundaries for VoiSona SMF
 * while eliminating same-pitch overlaps cleanly on 60-tick multiples (zero overlap, % 60 === 0).
 */
function quantizeGuideNotesForVoisona(
  notes: ReadonlyArray<{
    pitch: number;
    velocity: number;
    startTick: number;
    durationTicks: number;
  }>
): Array<{
  pitch: number;
  velocity: number;
  startTick: number;
  durationTicks: number;
}> {
  const snapped = notes
    .map((n) => ({
      pitch: Math.min(127, Math.max(0, Math.round(n.pitch))),
      velocity: Math.min(127, Math.max(1, Math.round(n.velocity))),
      startTick: Math.max(
        0,
        Math.round(n.startTick / VOISONA_GRID_TICKS) * VOISONA_GRID_TICKS
      ),
      durationTicks: Math.max(
        VOISONA_GRID_TICKS,
        Math.round(n.durationTicks / VOISONA_GRID_TICKS) * VOISONA_GRID_TICKS
      ),
    }))
    .sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);

  const lastByPitch = new Map<
    number,
    { pitch: number; velocity: number; startTick: number; durationTicks: number }
  >();
  const out: Array<{
    pitch: number;
    velocity: number;
    startTick: number;
    durationTicks: number;
  }> = [];

  for (const n of snapped) {
    const prev = lastByPitch.get(n.pitch);
    if (prev) {
      if (prev.startTick === n.startTick) {
        if (n.velocity > prev.velocity) {
          prev.velocity = n.velocity;
          prev.durationTicks = Math.max(prev.durationTicks, n.durationTicks);
        }
        continue;
      }
      const maxDur = n.startTick - prev.startTick;
      if (prev.durationTicks > maxDur) {
        prev.durationTicks = Math.max(
          VOISONA_GRID_TICKS,
          Math.floor(maxDur / VOISONA_GRID_TICKS) * VOISONA_GRID_TICKS
        );
      }
    }
    const copy = { ...n };
    out.push(copy);
    lastByPitch.set(n.pitch, copy);
  }
  return out;
}

export interface MultiTrackMidiExportResult {
  bytes: Uint8Array;
  ntrks: number;
  trackNames: string[];
  totalNotes: number;
  exportTarget: ExportTarget;
  vocalPitchBends: PitchBendEvent[];
}

function buildConductorTrack(song: SongConfig): Uint8Array {
  const { sf, mi } = keyToSharpsFlats(song.key, song.scale);
  const events: MidiTrackEvent[] = [
    createTrackNameEvent(0, 'Conductor'),
    createTempoEvent(0, song.bpm),
    createTimeSignatureEvent(0, 4, 2, 24, 8),
    createKeySignatureEvent(0, sf, mi),
  ];

  const typeCounts = new Map<string, number>();
  let cursorTick = 0;

  for (const section of song.sections) {
    const count = (typeCounts.get(section.type) ?? 0) + 1;
    typeCounts.set(section.type, count);

    const trimmed = section.name.trim();
    const markerLabel =
      trimmed.length > 0 && isAsciiString(trimmed)
        ? trimmed
        : `${section.type} ${count}`;

    events.push(createMarkerEvent(cursorTick, markerLabel));
    cursorTick += section.bars * TICKS_PER_BAR;
  }

  return buildMTrk(events);
}

function buildPerformanceTrack(spec: MidiExportTrackSpec): Uint8Array {
  const events: MidiTrackEvent[] = [createTrackNameEvent(0, spec.name)];
  if (spec.keySignature !== undefined) {
    events.push(
      createKeySignatureEvent(0, spec.keySignature.sf, spec.keySignature.mi)
    );
  }
  if (spec.program !== undefined) {
    events.push(createProgramChangeEvent(0, spec.channel, spec.program));
  }
  if (spec.rpnBendRangeSemitones !== undefined) {
    events.push(
      ...createPitchBendSensitivityRpnEvents(
        0,
        spec.channel,
        spec.rpnBendRangeSemitones,
        0
      )
    );
  }
  if (spec.pitchBends && spec.pitchBends.length > 0) {
    for (const pb of spec.pitchBends) {
      events.push(createPitchBendEvent(pb.tick, spec.channel, pb.value14Bit, 5));
    }
  }
  if (spec.controlChanges && spec.controlChanges.length > 0) {
    for (const cc of spec.controlChanges) {
      events.push(
        createControlChangeEvent(cc.tick, spec.channel, cc.controller, cc.value, 5)
      );
    }
  }

  const notesToWrite = spec.sanitizeOverlap
    ? sanitizeTrackNotes(
        spec.notes.map((n) => ({ ...n, channel: spec.channel })),
        5
      )
    : spec.notes;

  for (const n of notesToWrite) {
    const start = Math.max(0, Math.round(n.startTick));
    const end = start + Math.max(1, Math.round(n.durationTicks));
    events.push(createNoteOnEvent(start, spec.channel, n.pitch, n.velocity));
    events.push(createNoteOffEvent(end, spec.channel, n.pitch));
  }

  return buildMTrk(events);
}

export function buildVocalSmfTrack(
  rawVocalNotes: readonly GeneratedVocalNote[],
  target: ExportTarget,
  channel: number = TRACK_CHANNELS.vocal,
  program = 53
): {
  chunk: Uint8Array;
  adaptedNotes: GeneratedVocalNote[];
  pitchBends: PitchBendEvent[];
  bendRangeSemitones?: 2 | 4;
} {
  let normalizedInput = rawVocalNotes;
  let bendRangeSemitones: 2 | 4 | undefined;

  if (target === 'cubase_smf_expressive') {
    const has4 = rawVocalNotes.some(
      (n) => n.hasFall && n.fallConfig?.bendRangeSemitones === 4
    );
    const hasAnyFall = rawVocalNotes.some((n) => n.hasFall && n.fallConfig);
    bendRangeSemitones = has4
      ? 4
      : hasAnyFall
        ? (rawVocalNotes.find((n) => n.fallConfig)?.fallConfig?.bendRangeSemitones ?? 2)
        : 2;

    normalizedInput = rawVocalNotes.map((n) =>
      n.hasFall && n.fallConfig && n.fallConfig.bendRangeSemitones !== bendRangeSemitones
        ? {
            ...n,
            fallConfig: {
              ...n.fallConfig,
              bendRangeSemitones: bendRangeSemitones!,
            },
          }
        : n
    );
  }

  const { notes: adaptedNotes, pitchBends } = adaptNotesForExportTarget(
    normalizedInput,
    target
  );

  const spec: MidiExportTrackSpec = {
    name: 'Vocal',
    channel,
    program,
    keySignature: target === 'voisona_clean_smf' ? { sf: 0, mi: 0 } : undefined,
    rpnBendRangeSemitones:
      target === 'cubase_smf_expressive' ? bendRangeSemitones : undefined,
    pitchBends: target === 'cubase_smf_expressive' ? pitchBends : undefined,
    notes: adaptedNotes.map((n) => ({
      pitch: n.midiPitch,
      velocity: n.velocity,
      startTick: n.startTick,
      durationTicks: n.gateDuration,
    })),
  };

  return {
    chunk: buildPerformanceTrack(spec),
    adaptedNotes,
    pitchBends,
    bendRangeSemitones,
  };
}

export function canExportMidi(
  song: SongConfig,
  bandState: BandState,
  options?: Pick<MultiTrackMidiExportOptions, 'includedParts'>
): boolean {
  const included = resolveIncludedExportParts(options?.includedParts);
  if (!ALL_EXPORT_PARTS.some((p) => included[p])) {
    return false;
  }
  const tracks = selectSongTracks(song, bandState);
  if (!options?.includedParts) {
    return countTotalActiveNotes(tracks) > 0;
  }
  let count = 0;
  if (included.drums) count += tracks.drums.length + tracks.kick808.length;
  if (included.bass) count += tracks.bass.length;
  if (included.keyboard) count += tracks.keyboard.length;
  if (included.pad) count += tracks.pad.length;
  if (included.vocal) count += tracks.vocal.length;
  if (included.vocalHarmony) count += tracks.vocalHarmony.length;
  return count > 0;
}

export function exportMultiTrackMidi(
  song: SongConfig,
  bandState: BandState,
  options?: MultiTrackMidiExportOptions
): MultiTrackMidiExportResult {
  const included = resolveIncludedExportParts(options?.includedParts);
  if (!ALL_EXPORT_PARTS.some((p) => included[p])) {
    throw new Error('書き出すパートを1つ以上選択してください');
  }

  const exportTarget: ExportTarget =
    options?.exportTarget ?? 'cubase_smf_expressive';
  const tracks = selectSongTracks(song, bandState);

  // Adapt Vocal track according to exportTarget (Cubase Expressive PB vs VoiSona Clean Legato)
  const rawGenVocal = included.vocal ? toGeneratedVocalNotes(tracks.vocal) : [];
  let vocalBendRange: 2 | 4 | undefined;
  let normalizedGenVocal = rawGenVocal;
  if (included.vocal && exportTarget === 'cubase_smf_expressive') {
    const has4 = rawGenVocal.some(
      (n) => n.hasFall && n.fallConfig?.bendRangeSemitones === 4
    );
    const vocalGenreHint = `${song.sections[0]?.patternPresets?.vocal ?? ''} ${song.members.vocal?.patternPreset ?? ''} ${song.title ?? ''}`.toLowerCase();
    const genreDefaultBendRange: 2 | 4 =
      vocalGenreHint.includes('shoegaze') ||
      vocalGenreHint.includes('deftones') ||
      vocalGenreHint.includes('mixture') ||
      vocalGenreHint.includes('linkin')
        ? 4
        : 2;
    vocalBendRange = has4
      ? 4
      : (rawGenVocal.find((n) => n.fallConfig)?.fallConfig?.bendRangeSemitones ??
        genreDefaultBendRange);
    normalizedGenVocal = rawGenVocal.map((n) =>
      n.hasFall && n.fallConfig && n.fallConfig.bendRangeSemitones !== vocalBendRange
        ? {
            ...n,
            fallConfig: { ...n.fallConfig, bendRangeSemitones: vocalBendRange! },
          }
        : n
    );
  }

  const { notes: adaptedVocal, pitchBends: vocalPitchBends } = included.vocal
    ? adaptNotesForExportTarget(normalizedGenVocal, exportTarget)
    : { notes: [] as GeneratedVocalNote[], pitchBends: [] as PitchBendEvent[] };

  const specs: MidiExportTrackSpec[] = [];

  const isVoisonaClean = exportTarget === 'voisona_clean_smf';
  const formatGuideNotes = (
    raw: Array<{
      pitch: number;
      velocity: number;
      startTick: number;
      durationTicks: number;
    }>
  ) => (isVoisonaClean ? quantizeGuideNotesForVoisona(raw) : raw);

  if (included.drums) {
    if (song.split808KickTrack) {
      specs.push({
        name: 'Drums',
        channel: TRACK_CHANNELS.drums,
        notes: formatGuideNotes(
          tracks.drums.map((n) => ({
            pitch: n.pitch,
            velocity: n.velocity,
            startTick: n.startTick,
            durationTicks: n.durationTicks,
          }))
        ),
      });
      specs.push({
        name: '808 Kick',
        channel: TRACK_CHANNELS.kick808,
        program: 118, // Synth Drum
        notes: formatGuideNotes(
          tracks.kick808.map((n) => ({
            pitch: n.pitch,
            velocity: n.velocity,
            startTick: n.startTick,
            durationTicks: n.midiDurationTicks ?? n.durationTicks,
          }))
        ),
      });
    } else {
      const mergedDrums: ResolvedNote[] = [
        ...tracks.drums,
        ...tracks.kick808.map((n) => ({
          ...n,
          channel: TRACK_CHANNELS.drums,
        })),
      ].sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);

      specs.push({
        name: 'Drums',
        channel: TRACK_CHANNELS.drums,
        notes: formatGuideNotes(
          mergedDrums.map((n) => ({
            pitch: n.pitch,
            velocity: n.velocity,
            startTick: n.startTick,
            durationTicks: n.durationTicks,
          }))
        ),
      });
    }
  }

  if (included.bass) {
    specs.push({
      name: 'Bass',
      channel: TRACK_CHANNELS.bass,
      program: 33, // Electric Bass (finger)
      controlChanges: isVoisonaClean ? undefined : tracks.controlChanges?.bass,
      sanitizeOverlap: !isVoisonaClean,
      notes: formatGuideNotes(
        tracks.bass.map((n) => ({
          pitch: n.pitch,
          velocity: n.velocity,
          startTick: n.startTick,
          durationTicks: n.durationTicks,
        }))
      ),
    });
  }

  if (included.keyboard) {
    specs.push({
      name: 'Keyboard',
      channel: TRACK_CHANNELS.keyboard,
      program: 0, // Acoustic Grand Piano
      controlChanges: isVoisonaClean ? undefined : tracks.controlChanges?.keyboard,
      sanitizeOverlap: !isVoisonaClean,
      notes: formatGuideNotes(
        tracks.keyboard.map((n) => ({
          pitch: n.pitch,
          velocity: n.velocity,
          startTick: n.startTick,
          durationTicks: n.durationTicks,
        }))
      ),
    });
  }

  if (included.pad) {
    specs.push({
      name: 'PAD',
      channel: TRACK_CHANNELS.pad,
      program: 89, // Pad 2 (warm)
      controlChanges: isVoisonaClean ? undefined : tracks.controlChanges?.pad,
      sanitizeOverlap: !isVoisonaClean,
      notes: formatGuideNotes(
        tracks.pad.map((n) => ({
          pitch: n.pitch,
          velocity: n.velocity,
          startTick: n.startTick,
          durationTicks: n.durationTicks,
        }))
      ),
    });
  }

  const songKeySig = keyToSharpsFlats(song.key, song.scale);

  if (included.vocal) {
    specs.push({
      name: 'Vocal',
      channel: TRACK_CHANNELS.vocal,
      program: 53, // Voice Oohs
      keySignature: exportTarget === 'voisona_clean_smf' ? songKeySig : undefined,
      rpnBendRangeSemitones:
        exportTarget === 'cubase_smf_expressive' && adaptedVocal.length > 0
          ? vocalBendRange
          : undefined,
      pitchBends:
        exportTarget === 'cubase_smf_expressive' ? vocalPitchBends : undefined,
      notes: adaptedVocal.map((n) => ({
        pitch: n.midiPitch,
        velocity: n.velocity,
        startTick: n.startTick,
        durationTicks: n.gateDuration,
      })),
    });
  }

  if (included.vocalHarmony && tracks.vocalHarmony.length > 0) {
    const voiceProfile = resolveVocalVoiceProfile(song);
    const clampedHarmony = enforceMonophonicHarmonyNotes(
      tracks.vocalHarmony.map((n) => ({
        ...n,
        pitch: clampHarmonyPitchToVoiceRange(
          n.pitch,
          voiceProfile.minMidi,
          voiceProfile.maxMidi
        ),
      }))
    );

    // Apply VoiSona 60-tick clean monophonic alignment when exporting for VoiSona SMF
    const adaptedHarmony =
      exportTarget === 'voisona_clean_smf'
        ? enforceMonophonicHarmonyNotes(
            adaptNotesForExportTarget(
              toGeneratedVocalNotes(clampedHarmony),
              'voisona_clean_smf'
            ).notes.map((n) => ({
              pitch: clampHarmonyPitchToVoiceRange(
                n.midiPitch,
                voiceProfile.minMidi,
                voiceProfile.maxMidi
              ),
              velocity: n.velocity,
              startTick: n.startTick,
              durationTicks: n.gateDuration,
            }))
          )
        : clampedHarmony.map((n) => ({
            pitch: n.pitch,
            velocity: n.velocity,
            startTick: n.startTick,
            durationTicks: n.durationTicks,
          }));

    specs.push({
      name: 'Vocal Harmony',
      channel: TRACK_CHANNELS.vocalHarmony,
      program: 53, // Voice Oohs
      keySignature: exportTarget === 'voisona_clean_smf' ? songKeySig : undefined,
      notes: adaptedHarmony,
    });
  }

  const totalNotes = specs.reduce((sum, s) => sum + s.notes.length, 0);

  const activeSpecs = song.exportOnlyActiveTracks
    ? specs.filter((s) => s.notes.length > 0)
    : specs;

  const conductorChunk = buildConductorTrack(song);
  const perfChunks = activeSpecs.map(buildPerformanceTrack);
  const allChunks = [conductorChunk, ...perfChunks];

  return {
    bytes: buildMidiFile(1, allChunks, PPQ),
    ntrks: allChunks.length,
    trackNames: ['Conductor', ...activeSpecs.map((s) => s.name)],
    totalNotes,
    exportTarget,
    vocalPitchBends:
      included.vocal && exportTarget === 'cubase_smf_expressive'
        ? vocalPitchBends
        : [],
  };
}
