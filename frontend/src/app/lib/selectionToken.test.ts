import { afterEach, describe, expect, test, vi } from "vitest";
import * as jose from "jose";
import * as zlib from "zlib";
import {
  createSelectionToken,
  decodeSelection,
  encodeSelection,
  fileListDigest,
  resolveSelectionToken,
  SelectionTokenError,
  SELECTION_TOKEN_TTL_SECONDS,
  sortTarFiles,
} from "./selectionToken";

vi.mock("server-only", () => ({}));
vi.mock("./config", () => ({ getConfig: async () => ({}) }));
const secretState = { secret: "test-secret-test-secret-test-secret-test" };
vi.mock("./auth", () => ({
  getAuthConfig: () => ({ nextAuthSecret: secretState.secret }),
}));

function makeFiles(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    fileId: `EGAF${String(i).padStart(11, "0")}`,
    filePath: `dir${Math.floor(i / 100)}/sample_${String(i).padStart(6, "0")}.cram.c4gh`,
  }));
}

const FILES = sortTarFiles(makeFiles(5));

async function expectSelectionError(p: Promise<unknown>, status: number) {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(SelectionTokenError);
  expect((err as SelectionTokenError).status).toBe(status);
}

describe("sortTarFiles", () => {
  test("sorts by filePath and breaks ties by fileId, without mutating", () => {
    const input = [
      { fileId: "b", filePath: "x" },
      { fileId: "z", filePath: "a" },
      { fileId: "a", filePath: "x" },
    ];
    expect(sortTarFiles(input).map((f) => f.fileId)).toEqual(["z", "a", "b"]);
    expect(input.map((f) => f.fileId)).toEqual(["b", "z", "a"]);
  });
});

describe("encodeSelection / decodeSelection", () => {
  test("round-trips arbitrary selections", () => {
    const files = sortTarFiles(makeFiles(1000));
    const picked = new Set(
      files.filter((_, i) => i % 7 === 0 || i > 900).map((f) => f.fileId),
    );
    const decoded = decodeSelection(files, encodeSelection(files, picked));
    expect(new Set(decoded.map((f) => f.fileId))).toEqual(picked);
  });

  test("ignores fileIds that are not part of the file list", () => {
    const decoded = decodeSelection(
      FILES,
      encodeSelection(FILES, new Set(["nope", FILES[1].fileId])),
    );
    expect(decoded).toEqual([FILES[1]]);
  });

  test("a 100k-file contiguous selection stays far below URL limits", () => {
    const files = sortTarFiles(makeFiles(100_000));
    const picked = new Set(files.slice(0, 60_000).map((f) => f.fileId));
    const encoded = encodeSelection(files, picked);
    expect(encoded.length).toBeLessThan(200);
    expect(decodeSelection(files, encoded)).toHaveLength(60_000);
  });

  test("rejects a bitmap of the wrong length", () => {
    const other = sortTarFiles(makeFiles(64));
    const encoded = encodeSelection(other, new Set());
    expect(() => decodeSelection(FILES, encoded)).toThrow(SelectionTokenError);
  });

  test("rejects data that is not deflate", () => {
    expect(() => decodeSelection(FILES, "not-deflate!!")).toThrow(
      SelectionTokenError,
    );
  });

  test("refuses to inflate beyond the expected bitmap size", () => {
    const bomb = zlib
      .deflateRawSync(Buffer.alloc(1024 * 1024))
      .toString("base64url");
    expect(() => decodeSelection(FILES, bomb)).toThrow(SelectionTokenError);
  });
});

describe("createSelectionToken / resolveSelectionToken", () => {
  afterEach(() => {
    vi.useRealTimers();
    secretState.secret = "test-secret-test-secret-test-secret-test";
  });

  async function mint(selected: string[], subject = "alice") {
    return createSelectionToken({
      subject,
      datasetId: "ds1",
      sortedFiles: FILES,
      selected: new Set(selected),
    });
  }

  test("round-trips the selection for the same user and dataset", async () => {
    const token = await mint([FILES[0].fileId, FILES[3].fileId]);
    const resolved = await resolveSelectionToken({
      token,
      subject: "alice",
      datasetId: "ds1",
      sortedFiles: FILES,
    });
    expect(resolved).toEqual([FILES[0], FILES[3]]);
  });

  test("does not leak fileIds or file paths in the token", async () => {
    const token = await mint(FILES.map((f) => f.fileId));
    const claims = jose.decodeJwt(token);
    const text = JSON.stringify(claims);
    for (const f of FILES) {
      expect(text).not.toContain(f.fileId);
      expect(text).not.toContain(f.filePath);
    }
    expect(claims).toMatchObject({
      sub: "alice",
      aud: "tar-selection:ds1",
      n: FILES.length,
      fl: fileListDigest(FILES),
    });
    expect(claims.exp! - claims.iat!).toBe(SELECTION_TOKEN_TTL_SECONDS);
  });

  test("403 when presented by a different user", async () => {
    const token = await mint([FILES[0].fileId]);
    await expectSelectionError(
      resolveSelectionToken({
        token,
        subject: "mallory",
        datasetId: "ds1",
        sortedFiles: FILES,
      }),
      403,
    );
    await expectSelectionError(
      resolveSelectionToken({
        token,
        subject: undefined,
        datasetId: "ds1",
        sortedFiles: FILES,
      }),
      403,
    );
  });

  test("400 when used against another dataset", async () => {
    const token = await mint([FILES[0].fileId]);
    await expectSelectionError(
      resolveSelectionToken({
        token,
        subject: "alice",
        datasetId: "ds2",
        sortedFiles: FILES,
      }),
      400,
    );
  });

  test("409 when the dataset's file list changed", async () => {
    const token = await mint([FILES[0].fileId]);
    await expectSelectionError(
      resolveSelectionToken({
        token,
        subject: "alice",
        datasetId: "ds1",
        sortedFiles: sortTarFiles(makeFiles(6)),
      }),
      409,
    );
  });

  test("400 once the token has expired", async () => {
    const token = await mint([FILES[0].fileId]);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + (SELECTION_TOKEN_TTL_SECONDS + 60) * 1000);
    await expectSelectionError(
      resolveSelectionToken({
        token,
        subject: "alice",
        datasetId: "ds1",
        sortedFiles: FILES,
      }),
      400,
    );
  });

  test("400 when signed with a different secret", async () => {
    const token = await mint([FILES[0].fileId]);
    secretState.secret = "another-secret-another-secret-another";
    await expectSelectionError(
      resolveSelectionToken({
        token,
        subject: "alice",
        datasetId: "ds1",
        sortedFiles: FILES,
      }),
      400,
    );
  });

  test("400 when the payload was tampered with", async () => {
    const token = await mint([FILES[0].fileId]);
    const [h, , s] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...jose.decodeJwt(token), sub: "mallory" }),
    ).toString("base64url");
    await expectSelectionError(
      resolveSelectionToken({
        token: `${h}.${forged}.${s}`,
        subject: "mallory",
        datasetId: "ds1",
        sortedFiles: FILES,
      }),
      400,
    );
  });

  test("rejects an unsigned (alg=none) token", async () => {
    const unsigned = new jose.UnsecuredJWT({
      n: FILES.length,
      fl: fileListDigest(FILES),
      sel: encodeSelection(FILES, new Set([FILES[0].fileId])),
    })
      .setSubject("alice")
      .setAudience("tar-selection:ds1")
      .setExpirationTime("1h")
      .encode();
    await expectSelectionError(
      resolveSelectionToken({
        token: unsigned,
        subject: "alice",
        datasetId: "ds1",
        sortedFiles: FILES,
      }),
      400,
    );
  });
});
