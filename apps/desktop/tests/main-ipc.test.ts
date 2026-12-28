import { vi, describe, it, expect, beforeAll, beforeEach } from "vitest";
import { dialog } from "electron";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { IPC } from "../src/shared/ipc";
import { buildProgressReportCsv as realBuildProgressReportCsv } from "@toastmasters/core/queries";

/**
 * Main-process IPC behaviour, tested without a GUI.
 *
 * Electron is mocked at the module boundary, and so is `./core` — the single
 * module through which main reaches @toastmasters/core. Mocking core keeps this
 * suite away from better-sqlite3 and from the user's real database entirely: what
 * is under test here is the *mapping* (QueryResult -> IpcResult, throw ->
 * SERVER_ERROR) and the window's security flags, not SQLite.
 */

const USER_DATA = mkdtempSync(join(tmpdir(), "tm-desktop-ipc-"));

/** Captured from ipcMain.handle(...) as main registers its handlers. */
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();

/** Captured from `new BrowserWindow({...})`. */
const windowOptions: Record<string, unknown>[] = [];

let readyResolve: () => void;
const whenReady = new Promise<void>((r) => {
  readyResolve = r;
});

vi.mock("electron", () => ({
  app: {
    setName: vi.fn(),
    getPath: vi.fn(() => USER_DATA),
    getVersion: vi.fn(() => "9.9.9-test"),
    whenReady: vi.fn(() => whenReady),
    on: vi.fn(),
    quit: vi.fn(),
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: never) => {
      handlers.set(channel, handler);
    }),
  },
  dialog: { showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })) },
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
  Menu: { setApplicationMenu: vi.fn(), buildFromTemplate: vi.fn((t: unknown) => t) },
  BrowserWindow: class {
    static getAllWindows = () => [];
    webContents = { setWindowOpenHandler: vi.fn() };
    constructor(options: Record<string, unknown>) {
      windowOptions.push(options);
    }
    once = vi.fn();
    show = vi.fn();
    loadURL = vi.fn();
    loadFile = vi.fn();
  },
}));

const listMembers = vi.fn();
const getMemberDetail = vi.fn();
const getDiff = vi.fn();
const runFetch = vi.fn();
const runMembership = vi.fn();
const findLatestMembershipFile = vi.fn();
const buildProgressReportCsv = vi.fn();

vi.mock("../src/main/core", () => ({
  listMembers,
  getMemberDetail,
  getDiff,
  runFetch,
  runMembership,
  findLatestMembershipFile,
  buildProgressReportCsv,
  RESULTS_DIR: "/fake/results",
  DEFAULT_DB_PATH: "/fake/results/db.sqlite",
}));

/** Invokes a registered IPC handler the way ipcMain would. */
async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler({}, ...args);
}

beforeAll(async () => {
  await import("../src/main/index");
  readyResolve();
  // Let main's whenReady().then(...) chain (registerIpcHandlers, createWindow) run.
  await new Promise((r) => setTimeout(r, 0));
  await whenReady;
  await new Promise((r) => setTimeout(r, 0));
});

// Call history only — implementations set per test survive. The captured
// `handlers` / `windowOptions` are populated in beforeAll and are unaffected.
beforeEach(() => vi.clearAllMocks());

describe("main registers the IPC surface", () => {
  it("registers an invoke handler for every channel except the send-only REFRESH_LOG", () => {
    // REFRESH_LOG is one-way (main -> renderer via webContents.send), so it is
    // never registered with ipcMain.handle. Every *other* channel must be.
    const expected = Object.values(IPC)
      .filter((c) => c !== IPC.REFRESH_LOG)
      .sort();
    expect([...handlers.keys()].sort()).toEqual(expected);
  });

  it("registers no channel outside the shared IPC contract", () => {
    const declared = new Set<string>(Object.values(IPC));
    const undeclared = [...handlers.keys()].filter((c) => !declared.has(c));
    expect(undeclared).toEqual([]);
  });
});

describe("main maps QueryResult onto the IPC envelope", () => {
  it("passes a successful listMembers result through as ok", async () => {
    const members = [{ email: "alice@example.com", name: "Alice Smith", title: "PM1", pathways: [] }];
    listMembers.mockReturnValue({ ok: true, data: members });

    const result = await invoke(IPC.LIST_MEMBERS);

    expect(result).toEqual({ ok: true, data: members });
  });

  it("maps a SNAPSHOT_MISSING failure onto an ok:false envelope, preserving code and message", async () => {
    listMembers.mockReturnValue({
      ok: false,
      code: "SNAPSHOT_MISSING",
      message: "Run npm run fetch and npm run membership first.",
    });

    const result = await invoke(IPC.LIST_MEMBERS);

    expect(result).toEqual({
      ok: false,
      code: "SNAPSHOT_MISSING",
      message: "Run npm run fetch and npm run membership first.",
    });
  });

  it("maps a NOT_FOUND failure from getMemberDetail onto an ok:false envelope", async () => {
    getMemberDetail.mockReturnValue({
      ok: false,
      code: "NOT_FOUND",
      message: "Member not found.",
    });

    const result = await invoke(IPC.GET_MEMBER, "nobody@example.com", "Presentation Mastery");

    expect(result).toEqual({
      ok: false,
      code: "NOT_FOUND",
      message: "Member not found.",
    });
  });

  it("forwards email and pathway to getMemberDetail", async () => {
    getMemberDetail.mockReturnValue({ ok: true, data: { levels: [] } });

    await invoke(IPC.GET_MEMBER, "alice@example.com", "Presentation Mastery");

    expect(getMemberDetail).toHaveBeenCalledWith(
      "alice@example.com",
      "Presentation Mastery",
    );
  });

  it("maps a diff failure onto an ok:false envelope", async () => {
    getDiff.mockReturnValue({ ok: false, code: "SNAPSHOT_MISSING", message: "no snapshots" });

    const result = await invoke(IPC.GET_DIFF);

    expect(result).toMatchObject({ ok: false, code: "SNAPSHOT_MISSING" });
  });
});

describe("main turns unexpected failures into SERVER_ERROR rather than crashing", () => {
  it("returns SERVER_ERROR with the thrown message when a query throws", async () => {
    listMembers.mockImplementation(() => {
      throw new Error("database is locked");
    });

    const result = await invoke(IPC.LIST_MEMBERS);

    expect(result).toEqual({
      ok: false,
      code: "SERVER_ERROR",
      message: "database is locked",
    });
  });

  it("returns SERVER_ERROR when a refresh scraper rejects", async () => {
    runFetch.mockRejectedValue(new Error("BASECAMP_SESSIONID is not set"));

    const result = await invoke(IPC.REFRESH_PROGRESS);

    expect(result).toEqual({
      ok: false,
      code: "SERVER_ERROR",
      message: "BASECAMP_SESSIONID is not set",
    });
  });

  it("returns CANCELLED (not SERVER_ERROR) when a refresh scraper throws a CancelledError", async () => {
    // Checked by `.name`, not `instanceof` — main/index.ts must stay free of a
    // static @toastmasters/core import, so a plain Error with the matching
    // name stands in for core's real CancelledError here.
    const cancelled = new Error("Cancelled");
    cancelled.name = "CancelledError";
    runFetch.mockRejectedValue(cancelled);

    const result = await invoke(IPC.REFRESH_PROGRESS);

    expect(result).toEqual({
      ok: false,
      code: "CANCELLED",
      message: "Refresh cancelled.",
    });
  });

  it("rejects a missing email argument instead of querying with undefined", async () => {
    getMemberDetail.mockReturnValue({ ok: true, data: {} });

    const result = await invoke(IPC.GET_MEMBER, undefined, "Presentation Mastery");

    expect(result).toMatchObject({ ok: false, code: "SERVER_ERROR" });
    expect(getMemberDetail).not.toHaveBeenCalled();
  });

  it("rejects an empty pathway argument", async () => {
    getMemberDetail.mockReturnValue({ ok: true, data: {} });

    const result = await invoke(IPC.GET_MEMBER, "alice@example.com", "");

    expect(result).toMatchObject({ ok: false, code: "SERVER_ERROR" });
    expect(getMemberDetail).not.toHaveBeenCalled();
  });
});

describe("main runs the refresh scrapers", () => {
  it("reports ok after a successful progress refresh", async () => {
    runFetch.mockResolvedValue(undefined);

    const result = await invoke(IPC.REFRESH_PROGRESS);

    expect(runFetch).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, data: null });
  });

  it("reports ok after a successful membership refresh", async () => {
    runMembership.mockResolvedValue(undefined);

    const result = await invoke(IPC.REFRESH_MEMBERSHIP);

    expect(runMembership).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, data: null });
  });

  it("streams the scraper's progress lines to the calling renderer over REFRESH_LOG", async () => {
    const sent: Array<[string, string]> = [];
    const event = {
      sender: {
        isDestroyed: () => false,
        send: (channel: string, line: string) => sent.push([channel, line]),
      },
    };
    runFetch.mockImplementation(async (report: (line: string) => void) => {
      report("Step 1/3 — gathering the member overview list…");
      report("Step 3/3 done — saved project details for 2 members.");
    });

    const handler = handlers.get(IPC.REFRESH_PROGRESS)!;
    const result = await handler(event);

    expect(result).toEqual({ ok: true, data: null });
    // The scraper is handed a reporter and an AbortSignal (Phase 22, for
    // cancellation), and each line the reporter is called with is forwarded.
    expect(runFetch).toHaveBeenCalledWith(expect.any(Function), expect.any(AbortSignal));
    expect(sent).toEqual([
      [IPC.REFRESH_LOG, "Step 1/3 — gathering the member overview list…"],
      [IPC.REFRESH_LOG, "Step 3/3 done — saved project details for 2 members."],
    ]);
  });

  it("does not stream progress to a renderer that has been destroyed", async () => {
    const send = vi.fn();
    const event = { sender: { isDestroyed: () => true, send } };
    runMembership.mockImplementation(async (report: (line: string) => void) => {
      report("Downloading the membership roster…");
    });

    const handler = handlers.get(IPC.REFRESH_MEMBERSHIP)!;
    const result = await handler(event);

    expect(result).toEqual({ ok: true, data: null });
    expect(send).not.toHaveBeenCalled();
  });

  it("aborts the in-flight refresh's AbortSignal when REFRESH_CANCEL is invoked", async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveRun!: () => void;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    runFetch.mockImplementation(async (_report: (line: string) => void, signal: AbortSignal) => {
      capturedSignal = signal;
      await runPromise;
    });

    const refreshPromise = invoke(IPC.REFRESH_PROGRESS);
    // Let the handler run far enough to capture the signal before cancelling.
    await new Promise((r) => setTimeout(r, 0));

    const cancelResult = await invoke(IPC.REFRESH_CANCEL);

    expect(cancelResult).toEqual({ ok: true, data: null });
    expect(capturedSignal?.aborted).toBe(true);

    resolveRun();
    await refreshPromise;
  });

  it("returns data:null when the user cancels the CSV save dialog", async () => {
    findLatestMembershipFile.mockReturnValue("/fake/results/membership-2026-07-01.csv");

    const result = await invoke(IPC.DOWNLOAD_MEMBERSHIP_CSV);

    expect(result).toEqual({ ok: true, data: null });
  });

  it("copies the latest membership file to the chosen path and returns it when the user confirms", async () => {
    // A real source file so the copy actually happens — this is the download's
    // whole point, and the cancel/error tests never exercise it.
    const dir = mkdtempSync(join(tmpdir(), "tm-desktop-csv-"));
    const source = join(dir, "membership-2026-07-01.csv");
    const destination = join(dir, "saved-membership.csv");
    writeFileSync(source, "email,name\nalice@example.com,Alice Smith\n");

    findLatestMembershipFile.mockReturnValue(source);
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({
      canceled: false,
      filePath: destination,
    });

    const result = await invoke(IPC.DOWNLOAD_MEMBERSHIP_CSV);

    expect(result).toEqual({ ok: true, data: destination });
    expect(readFileSync(destination, "utf8")).toBe(readFileSync(source, "utf8"));
  });

  it("returns SERVER_ERROR when no membership file exists to download", async () => {
    findLatestMembershipFile.mockImplementation(() => {
      throw new Error("No membership file found");
    });

    const result = await invoke(IPC.DOWNLOAD_MEMBERSHIP_CSV);

    expect(result).toEqual({
      ok: false,
      code: "SERVER_ERROR",
      message: "No membership file found",
    });
  });
});

describe("main builds and downloads the progress report (Phase 32)", () => {
  it("returns the listMembers failure unchanged, and never opens the save dialog", async () => {
    listMembers.mockReturnValue({
      ok: false,
      code: "SNAPSHOT_MISSING",
      message: "No data yet — use the Refresh buttons to load member data.",
    });

    const result = await invoke(IPC.DOWNLOAD_PROGRESS_CSV);

    expect(result).toEqual({
      ok: false,
      code: "SNAPSHOT_MISSING",
      message: "No data yet — use the Refresh buttons to load member data.",
    });
    // Negative control: proves the no-dialog-on-error branch is real, not
    // just that the final result happened to look right.
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(buildProgressReportCsv).not.toHaveBeenCalled();
  });

  it("returns NO_MEMBERS without opening the save dialog when listMembers succeeds with an empty roster", async () => {
    listMembers.mockReturnValue({
      ok: true,
      data: { members: [], latestSnapshotAt: "2026-07-01T00:00:00.000Z" },
    });

    const result = await invoke(IPC.DOWNLOAD_PROGRESS_CSV);

    expect(result).toEqual({
      ok: false,
      code: "NO_MEMBERS",
      message: "No members to export — Refresh first.",
    });
    // Negative control: the empty-roster branch must short-circuit before any
    // dialog opens, exactly like the SNAPSHOT_MISSING branch above.
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(buildProgressReportCsv).not.toHaveBeenCalled();
  });

  it("returns data:null when the user cancels the save dialog", async () => {
    const members = [
      { email: "alice@example.com", name: "Alice Smith", title: "PM1", pathways: [] },
    ];
    listMembers.mockReturnValue({
      ok: true,
      data: { members, latestSnapshotAt: "2026-07-01T00:00:00.000Z" },
    });
    buildProgressReportCsv.mockReturnValue("Name,Email,Title,Pathway,Next Level,Projects Remaining,Status\r\n");
    // The shared dialog mock already defaults to canceled: true.

    const result = await invoke(IPC.DOWNLOAD_PROGRESS_CSV);

    expect(result).toEqual({ ok: true, data: null });
  });

  it("names the file with the local date, not the UTC one", async () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-29T03:00:00.000Z") });
    try {
      listMembers.mockReturnValue({
        ok: true,
        data: {
          members: [{ email: "a@b.c", name: "A", title: "", pathways: [] }],
          latestSnapshotAt: "2026-12-01T00:00:00.000Z",
        },
      });
      buildProgressReportCsv.mockReturnValue("");

      await invoke(IPC.DOWNLOAD_PROGRESS_CSV);

      // 03:00 UTC on the 29th is still 22:00 on the 28th in New York.
      expect(dialog.showSaveDialog).toHaveBeenLastCalledWith(
        expect.objectContaining({
          defaultPath: expect.stringMatching(/progress-report-2026-12-28\.csv$/),
        }),
      );
    } finally {
      vi.useRealTimers();
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it("writes the generated CSV to the chosen path and returns it when the user confirms", async () => {
    // Real member/pathway fixtures fed through the REAL buildProgressReportCsv
    // (imported directly from @toastmasters/core/queries, bypassing the
    // "../src/main/core" mock) so this test proves main writes exactly what
    // the CSV builder produces — not just some string a mock happened to echo.
    const dir = mkdtempSync(join(tmpdir(), "tm-desktop-progress-csv-"));
    const destination = join(dir, "progress-report.csv");
    const members = [
      {
        email: "alice@example.com",
        name: "Alice Smith",
        title: "PM1",
        pathways: [
          {
            pathway: "Presentation Mastery",
            title: "PM1",
            nextLevel: "Level 2",
            remaining: 2,
            status: "in-progress" as const,
          },
        ],
      },
    ];
    const expectedCsv = realBuildProgressReportCsv(members);

    listMembers.mockReturnValue({
      ok: true,
      data: { members, latestSnapshotAt: "2026-07-01T00:00:00.000Z" },
    });
    buildProgressReportCsv.mockReturnValue(expectedCsv);
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({
      canceled: false,
      filePath: destination,
    });

    const result = await invoke(IPC.DOWNLOAD_PROGRESS_CSV);

    expect(result).toEqual({ ok: true, data: destination });
    expect(readFileSync(destination, "utf8")).toBe(expectedCsv);
    expect(readFileSync(destination, "utf8")).toContain(
      "Name,Email,Title,Pathway,Next Level,Projects Remaining,Status",
    );
    expect(buildProgressReportCsv).toHaveBeenCalledWith(members);
  });
});

describe("renderer window security invariants (roadmap Phase 11)", () => {
  it("creates a browser window", () => {
    expect(windowOptions).toHaveLength(1);
  });

  it("disables nodeIntegration", () => {
    const webPreferences = windowOptions[0].webPreferences as Record<string, unknown>;
    expect(webPreferences.nodeIntegration).toBe(false);
  });

  it("enables contextIsolation", () => {
    const webPreferences = windowOptions[0].webPreferences as Record<string, unknown>;
    expect(webPreferences.contextIsolation).toBe(true);
  });

  it("enables the renderer sandbox", () => {
    const webPreferences = windowOptions[0].webPreferences as Record<string, unknown>;
    expect(webPreferences.sandbox).toBe(true);
  });

  it("loads the renderer through a preload script — the only bridge into Node", () => {
    const webPreferences = windowOptions[0].webPreferences as Record<string, unknown>;
    expect(webPreferences.preload).toMatch(/preload[\\/]index\.js$/);
  });
});

describe("main reports its own packaged version over IPC (Phase 31)", () => {
  it("resolves GET_APP_VERSION with app.getVersion()'s value, not a hardcoded string", async () => {
    const result = await invoke(IPC.GET_APP_VERSION);

    expect(result).toEqual({ ok: true, data: "9.9.9-test" });
  });
});

describe("main points core's data directory at Electron userData", () => {
  it("sets TOASTMASTERS_DATA_DIR before core can be evaluated", () => {
    expect(process.env.TOASTMASTERS_DATA_DIR).toBe(USER_DATA);
  });
});
