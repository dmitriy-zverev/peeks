import { describe, expect, it } from "vitest";

import {
  ARTIFACT_SPECS,
  buildPinUpdate,
  compareVersions,
  isNewerVersion,
  normalizeVersionTag,
  parseChecksums,
  parseVersion,
  planPinUpdate,
} from "./update-engine-pin.mjs";

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);
const hashC = "c".repeat(64);
const hashD = "d".repeat(64);

const checksumText = [
  `${hashA}  opencode-darwin-arm64.zip`,
  `${hashB}  opencode-darwin-x64.zip`,
  `${hashC}  opencode-windows-x64.zip`,
  `${hashD}  opencode-linux-x64.tar.gz`,
].join("\n");

const assetNames = [
  "opencode-darwin-arm64.zip",
  "opencode-darwin-x64.zip",
  "opencode-windows-x64.zip",
  "opencode-linux-x64.tar.gz",
  "SHA256SUMS",
];

const release = (tag = "v2.8.0", assets = assetNames) => ({
  tag_name: tag,
  html_url: `https://github.com/anomalyco/opencode/releases/tag/${tag}`,
  assets: assets.map((name) => ({
    name,
    browser_download_url: `https://example.test/${name}`,
  })),
});

const currentPin = {
  version: "v2.7.0",
  artifacts: {
    "aarch64-apple-darwin": { asset: "old.zip", sha256: "0".repeat(64), binary: "opencode" },
  },
};

describe("engine version comparison", () => {
  it("normalizes and parses tags", () => {
    expect(parseVersion("v2.7.0")).toEqual({
      major: 2,
      minor: 7,
      patch: 0,
      prerelease: [],
    });
    expect(parseVersion("2.8.0-beta.1").prerelease).toEqual(["beta", "1"]);
    expect(normalizeVersionTag("2.8.0")).toBe("v2.8.0");
    expect(normalizeVersionTag("v2.8.0")).toBe("v2.8.0");
    expect(() => parseVersion("latest")).toThrow(/invalid engine version/);
  });

  it("orders releases", () => {
    expect(compareVersions("v2.8.0", "v2.7.0")).toBe(1);
    expect(compareVersions("v2.7.0", "v2.7.0")).toBe(0);
    expect(compareVersions("v2.7.0", "v2.8.0")).toBe(-1);
    expect(compareVersions("v2.10.0", "v2.9.0")).toBe(1);
    expect(compareVersions("v2.8.0-beta.1", "v2.8.0")).toBe(-1);
    expect(compareVersions("v2.8.0-beta.2", "v2.8.0-beta.1")).toBe(1);
    expect(compareVersions("v2.8.0-beta.10", "v2.8.0-beta.2")).toBe(1);
    expect(isNewerVersion("v2.8.0", "v2.7.0")).toBe(true);
    expect(isNewerVersion("v2.7.0", "v2.7.0")).toBe(false);
  });
});

describe("parseChecksums", () => {
  it("parses sha256sum lines, star markers and CRLF", () => {
    const parsed = parseChecksums(
      `\n${hashA}  opencode-darwin-arm64.zip\r\n${hashB} *opencode-darwin-x64.zip\n`,
    );
    expect(parsed).toEqual({
      "opencode-darwin-arm64.zip": hashA,
      "opencode-darwin-x64.zip": hashB,
    });
  });

  it("rejects malformed lines", () => {
    expect(() => parseChecksums(`not-a-checksum  opencode-darwin-arm64.zip`)).toThrow(
      /unexpected SHA256SUMS line/,
    );
  });
});

describe("planPinUpdate", () => {
  it("maps expected assets and checksums for every target", () => {
    const planned = planPinUpdate(release(), checksumText);
    expect(planned.version).toBe("v2.8.0");
    expect(Object.keys(planned.artifacts)).toEqual(Object.keys(ARTIFACT_SPECS));
    expect(planned.artifacts).toEqual({
      "aarch64-apple-darwin": {
        asset: "opencode-darwin-arm64.zip",
        sha256: hashA,
        binary: "opencode",
      },
      "x86_64-apple-darwin": {
        asset: "opencode-darwin-x64.zip",
        sha256: hashB,
        binary: "opencode",
      },
      "x86_64-pc-windows-msvc": {
        asset: "opencode-windows-x64.zip",
        sha256: hashC,
        binary: "opencode.exe",
      },
      "x86_64-unknown-linux-gnu": {
        asset: "opencode-linux-x64.tar.gz",
        sha256: hashD,
        binary: "opencode",
      },
    });
  });

  it("fails loudly when an expected asset is missing", () => {
    const assets = assetNames.filter((name) => name !== "opencode-windows-x64.zip");
    expect(() => planPinUpdate(release("v2.8.0", assets), checksumText)).toThrow(
      /missing expected asset opencode-windows-x64\.zip/,
    );
  });

  it("fails loudly when SHA256SUMS is missing", () => {
    const assets = assetNames.filter((name) => name !== "SHA256SUMS");
    expect(() => planPinUpdate(release("v2.8.0", assets), checksumText)).toThrow(
      /missing the SHA256SUMS asset/,
    );
  });

  it("fails loudly when a checksum entry is missing", () => {
    const text = checksumText
      .split("\n")
      .filter((line) => !line.endsWith("opencode-linux-x64.tar.gz"))
      .join("\n");
    expect(() => planPinUpdate(release(), text)).toThrow(
      /missing an entry for opencode-linux-x64\.tar\.gz/,
    );
  });
});

describe("buildPinUpdate", () => {
  it("replaces version and artifacts for a newer release", () => {
    const next = buildPinUpdate(currentPin, release("2.8.0"), checksumText);
    expect(next.version).toBe("v2.8.0");
    expect(next.artifacts["aarch64-apple-darwin"].sha256).toBe(hashA);
    expect(Object.keys(next.artifacts)).toHaveLength(4);
  });

  it("refuses to move backwards or stay on the same version", () => {
    expect(() => buildPinUpdate(currentPin, release("v2.7.0"), checksumText)).toThrow(
      /not newer than pinned v2\.7\.0/,
    );
    expect(() => buildPinUpdate(currentPin, release("v2.6.9"), checksumText)).toThrow(
      /not newer than pinned/,
    );
  });
});
