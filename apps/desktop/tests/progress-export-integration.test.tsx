// @vitest-environment jsdom
//
// Phase 32 end-to-end wiring for "Export Report", alongside the Phase 31
// version suffix it shares the header, preload bridge and IPC table with.
//
// Every other suite mocks one side of a seam: DashboardView/App mock
// `lib/api`, preload mocks `ipcRenderer`, and main-ipc mocks `./core`. Each can
// therefore stay green while two halves disagree. Here only Electron itself is
// faked (ipcRenderer.invoke is routed to whatever main registered with
// ipcMain.handle, structured-cloned as the real boundary does); App, lib/api,
// preload, main, core and SQLite are all real.
import { dialog } from "electron";
import { existsSync, mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MemberProgress } from "@toastmasters/core/types";

const { electronState } = vi.hoisted(() => ({
  electronState: {
    userData: "",
    handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  },
}));

vi.mock("electron", () => ({
  app: {
    setName: vi.fn(),
    getPath: () => electronState.userData,
    getVersion: () => "9.9.9-test",
    whenReady: () => Promise.resolve(),
    on: vi.fn(),
    quit: vi.fn(),
  },
  ipcMain: {
    handle: (channel: string, handler: never) => electronState.handlers.set(channel, handler),
  },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => {
      const handler = electronState.handlers.get(channel);
      if (!handler) throw new Error(`No handler registered for '${channel}'`);
      return structuredClone(await handler({}, ...structuredClone(args)));
    },
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => Object.assign(window, { [key]: api }),
  },
  dialog: { showSaveDialog: vi.fn() },
  session: {
    fromPartition: () => ({ cookies: { get: async () => [] } }),
  },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
  Menu: { setApplicationMenu: vi.fn(), buildFromTemplate: vi.fn() },
  BrowserWindow: class {
    static getAllWindows = () => [];
    webContents = { setWindowOpenHandler: vi.fn() };
    once = vi.fn();
    loadURL = vi.fn();
    loadFile = vi.fn();
  },
}));

if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = vi.fn();

const originalDataDir = process.env.TOASTMASTERS_DATA_DIR;

function progressRow(firstName: string, email: string, pathName: string): MemberProgress {
  return {
    user: { first_name: firstName, last_name: "García", email },
    path_name: pathName,
    progression: {},
  } as unknown as MemberProgress;
}

beforeAll(async () => {
  electronState.userData = mkdtempSync(join(tmpdir(), "tm-desktop-export-e2e-"));
  await import("../src/preload/index");
  await import("../src/main/index");
  await waitFor(() => expect(electronState.handlers.size).toBeGreaterThan(0));

  // Main has pointed core at the temp userData by now, so this seeds the same
  // database file the export handler reads.
  const db = await import("@toastmasters/core/db");
  expect(db.DEFAULT_DB_PATH).toBe(join(electronState.userData, "db.sqlite"));
  db.snapshotProgress([
    progressRow("José", "jose@example.com", "Presentation Mastery"),
    progressRow("José", "jose@example.com", "Dynamic Leadership"),
    progressRow("=HYPERLINK(1)", "eve@example.com", "Presentation Mastery"),
  ]);
  db.snapshotMembership(
    "Name,Email,Status (*),Credentials\n" +
      "José García,jose@example.com,PaidMember,\n" +
      "Eve García,eve@example.com,PaidMember,\n",
  );
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.TOASTMASTERS_DATA_DIR;
  else process.env.TOASTMASTERS_DATA_DIR = originalDataDir;
});

beforeEach(() => vi.mocked(dialog.showSaveDialog).mockReset());

async function renderApp() {
  const { App } = await import("../src/renderer/App");
  render(<App />);
  await screen.findByText(/^2 members ·/);
}

describe("Export Report through the real renderer, preload, main and core", () => {
  it("writes the BOM-prefixed, formula-neutralized CSV to the chosen path and toasts it", async () => {
    const destination = join(electronState.userData, "report.csv");
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: destination });
    await renderApp();

    fireEvent.click(screen.getByRole("button", { name: "Export Report" }));

    await screen.findByText(`Saved to ${destination}`);
    // Bytes, not a decoded string: the BOM must survive the write to disk.
    expect([...readFileSync(destination).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(readFileSync(destination, "utf8").slice(1).split("\r\n")).toEqual([
      "Name,Email,Title,Pathway,Next Level,Projects Remaining,Status",
      "'=HYPERLINK(1) García,eve@example.com,,Presentation Mastery,Level 1,0,Not Started",
      "José García,jose@example.com,,Presentation Mastery,Level 1,0,Not Started",
      "José García,jose@example.com,,Dynamic Leadership,Level 1,0,Not Started",
      "",
    ]);
  });

  it("surfaces a failed write (e.g. the CSV is open in Excel) as an error toast", async () => {
    const destination = join(electronState.userData, "missing-dir", "report.csv");
    vi.mocked(dialog.showSaveDialog).mockResolvedValue({ canceled: false, filePath: destination });
    await renderApp();

    fireEvent.click(screen.getByRole("button", { name: "Export Report" }));

    await screen.findByText(/ENOENT/);
    expect(existsSync(destination)).toBe(false);
  });

  it("shows the version suffix and window title alongside both CSV buttons", async () => {
    await renderApp();

    await screen.findByText("v9.9.9-test");
    expect(document.title).toBe("Toastmasters Dashboard v9.9.9-test");
    expect(screen.getByRole("button", { name: "Membership CSV" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export Report" })).toBeInTheDocument();
  });
});
