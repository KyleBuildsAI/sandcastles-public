/**
 * Unit tests for video + audio artifact classification (added for the
 * video_generate / music_generate tools). Run from services/api with:
 *   npm run test:classify-media
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyArtifact, mimeForArtifact } from "../lib/artifacts/classify.js";

test("video files classify as the video renderer (previewable, auto-open)", () => {
  for (const f of ["clip.mp4", "movie.webm", "take.mov"]) {
    const c = classifyArtifact(f, null);
    assert.equal(c.artifact_type, "video", f);
    assert.equal(c.renderer_type, "video", f);
    assert.equal(c.is_previewable, true);
    assert.equal(c.auto_open_preference, "auto");
  }
});

test("audio files classify as the audio renderer", () => {
  for (const f of ["song.mp3", "voice.wav", "track.m4a", "loop.ogg"]) {
    const c = classifyArtifact(f, null);
    assert.equal(c.artifact_type, "audio", f);
    assert.equal(c.renderer_type, "audio", f);
    assert.equal(c.is_previewable, true);
  }
});

test("explicit video/audio hints classify correctly", () => {
  assert.equal(classifyArtifact("x", null, "video").renderer_type, "video");
  assert.equal(classifyArtifact("x", null, "audio").renderer_type, "audio");
});

test("the mime map covers the new media extensions", () => {
  assert.equal(mimeForArtifact("a.mp4"), "video/mp4");
  assert.equal(mimeForArtifact("a.webm"), "video/webm");
  assert.equal(mimeForArtifact("a.mov"), "video/quicktime");
  assert.equal(mimeForArtifact("a.mp3"), "audio/mpeg");
  assert.equal(mimeForArtifact("a.wav"), "audio/wav");
  assert.equal(mimeForArtifact("a.m4a"), "audio/mp4");
  assert.equal(mimeForArtifact("a.ogg"), "audio/ogg");
});
