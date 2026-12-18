// Tab 2: ESP32 radio module, programmed with esptool-js through the
// "Serial Monitor" port of the e-puck2 programmer.
// Equivalent of program_esp32.sh:
//   esptool.py --chip esp32 --baud 115200 --before default_reset --after hard_reset
//     write_flash -z --flash_mode dio --flash_freq 40m --flash_size detect
//     0x1000 bootloader.bin 0x10000 ESP32_E-Puck_2.bin 0x8000 partitions_singleapp.bin

import {
  ClassicReset,
  ESPLoader,
  FlashFreqValues,
  FlashModeValues,
  FlashSizeValues,
  HardReset,
  IEspLoaderTerminal,
  Transport,
} from "esptool-js";
import { RadioFirmware, downloadAll, loadManifest, versionText, radioSummary } from "./catalog";
import { formatSize, hex32 } from "./firmware";
import { bindSourceSwitch, forceLocal, renderMeta, showListError } from "./sourceUi";
import { md5 } from "./md5";
import { PART_SIZE, splitImages, writeParts } from "./espWriter";
import { GdbClient, TimeoutError } from "./gdb";
// Other tools compared on the robot (see README, "ESP32 flashing tools: test results"); to compare
// them again, uncomment these imports, the dispatch in flash() and the #esp-tool select in index.html.
// import { flashWithEspWebFlasher } from "./espWebFlasher";
// import { flashWithTasmota } from "./espTasmota";
import legacyStub from "./stubs/esp32-legacy.json";

/** Flashing tool. Only "rom" is offered (the #esp-tool select is commented out in index.html). */
export type EspTool = "rom" | "legacy-stub" | "esp-web-flasher" | "tasmota";
import { $, Logger, Progress, bindDropZone, errorMessage, escapeHtml, parseAddress, runExclusive, sleep, withPortHint } from "./ui";

const PROGRAMMER_FILTER = { usbVendorId: 0x1d50, usbProductId: 0x6018 };
const ROM_BAUD = 115200;

interface ImageRow {
  label: string;
  offset: string;
  file: File | null;
}

const DEFAULT_ROWS: ImageRow[] = [
  { label: "Bootloader", offset: "0x1000", file: null },
  { label: "Partition table", offset: "0x8000", file: null },
  { label: "Application", offset: "0x10000", file: null },
];

/** Guess the role of a .bin file from its name (e-puck2 / ESP-IDF naming). */
function classify(name: string): number {
  const n = name.toLowerCase();
  if (n.includes("bootloader")) return 0;
  if (n.includes("partition")) return 1;
  return 2;
}

export function initEsp32() {
  const root = $("#tab-esp32");
  const log = new Logger($(".log", root));
  const progress = new Progress($(".progress", root));
  const btn = $<HTMLButtonElement>(".btn-program", root);
  const clearBtn = $<HTMLButtonElement>(".btn-clear", root);
  const rowsEl = $(".image-rows", root);
  const addBtn = $<HTMLButtonElement>(".btn-add-row", root);
  const modeInputs = [...root.querySelectorAll<HTMLInputElement>("input[name=esp-mode]")];
  const separatePane = $(".mode-separate", root);
  const mergedPane = $(".mode-merged", root);
  const mergedInfo = $(".merged-info", root);
  const mergedOffset = $<HTMLInputElement>("#esp-merged-offset", root);
  const baudSel = $<HTMLSelectElement>("#esp-baud", root);
  const baudCustom = $<HTMLInputElement>("#esp-baud-custom", root);
  const flashMode = $<HTMLSelectElement>("#esp-flash-mode", root);
  const flashFreq = $<HTMLSelectElement>("#esp-flash-freq", root);
  const flashSize = $<HTMLSelectElement>("#esp-flash-size", root);
  const eraseAll = $<HTMLInputElement>("#esp-erase-all", root);
  const verify = $<HTMLInputElement>("#esp-verify", root);
  const toolSel = root.querySelector<HTMLSelectElement>("#esp-tool"); // commented out in index.html
  const trace = $<HTMLInputElement>("#esp-trace", root);
  const blockPause = $<HTMLInputElement>("#esp-block-pause", root);
  const advanced = $<HTMLFieldSetElement>("#esp-advanced", root);
  const advancedEdit = $<HTMLInputElement>("#esp-advanced-edit", root);

  // Advanced options are locked (greyed out) by default; unlocking enables editing,
  // locking again restores the defaults written in the HTML.
  advancedEdit.addEventListener("change", () => {
    const edit = advancedEdit.checked;
    advanced.disabled = !edit;
    advanced.classList.toggle("locked", !edit);
    if (!edit) {
      for (const el of advanced.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) {
        if (el === advancedEdit) continue;
        if (el instanceof HTMLSelectElement) {
          for (const o of el.options) o.selected = o.defaultSelected;
        } else if (el.type === "checkbox") {
          el.checked = el.defaultChecked;
        } else {
          el.value = el.defaultValue;
        }
        el.dispatchEvent(new Event("change"));
      }
    }
  });

  let rows: ImageRow[] = DEFAULT_ROWS.map((r) => ({ ...r }));
  let mergedFile: File | null = null;

  const mode = () => (modeInputs.find((i) => i.checked)?.value ?? "separate") as "separate" | "merged";

  // ---- Official firmware: the robot version (2.0/2.1 or 2.2 with PSRAM) must be chosen explicitly.
  const hwInputs = [...root.querySelectorAll<HTMLInputElement>("input[name=esp-hw]")];
  const fwSelect = $<HTMLSelectElement>("#esp-fw", root);
  const fwMeta = $(".fw-meta", root);
  let radio: RadioFirmware[] = [];
  let listError = false;
  const hardware = () => hwInputs.find((i) => i.checked)?.value as RadioFirmware["hardware"] | undefined;
  const forHardware = () => radio.filter((e) => e.hardware === hardware());
  const selected = () => forHardware()[fwSelect.selectedIndex] ?? null;

  function refreshOfficial() {
    if (listError) return;
    const list = forHardware();
    fwSelect.disabled = !hardware();
    fwSelect.innerHTML = hardware()
      ? list
          .map((e, i) => {
            const radio = radioSummary(e.features);
            const text = `${e.label} ${versionText(e)}${radio ? ` · ${radio}` : ""}`;
            return `<option>${escapeHtml(text)}${i === 0 ? " — latest" : ""}</option>`;
          })
          .join("")
      : `<option>Choose the robot version first</option>`;
    showMeta();
  }
  function showMeta() {
    const e = selected();
    renderMeta(fwMeta, e, e ? e.images.map((i) => i.file) : []);
    updateButton();
  }
  hwInputs.forEach((i) => i.addEventListener("change", refreshOfficial));
  fwSelect.addEventListener("change", showMeta);

  const source = bindSourceSwitch(root, "esp", () => updateButton());

  function updateButton() {
    if (source() === "official") btn.disabled = !selected();
    else btn.disabled = mode() === "merged" ? !mergedFile : !rows.some((r) => r.file);
  }

  loadManifest()
    .then((m) => {
      radio = m.radio;
      refreshOfficial();
    })
    .catch((e) => {
      listError = true;
      showListError(fwMeta, errorMessage(e));
      forceLocal(root, "esp");
    });

  function renderRows() {
    rowsEl.innerHTML = "";
    rows.forEach((row, i) => {
      const tr = document.createElement("div");
      tr.className = "image-row";
      tr.innerHTML = `
        <input class="row-label" type="text" value="${escapeHtml(row.label)}" aria-label="Image name">
        <label class="row-file ${row.file ? "has-file" : ""}">
          <input type="file" accept=".bin" hidden>
          <span>${row.file ? escapeHtml(row.file.name) + ` <em>${formatSize(row.file.size)}</em>` : "Choose .bin…"}</span>
        </label>
        <input class="row-offset mono" type="text" value="${escapeHtml(row.offset)}" aria-label="Flash offset" spellcheck="false">
        <button class="icon-btn row-remove" title="Remove" aria-label="Remove image">✕</button>`;
      const labelIn = $<HTMLInputElement>(".row-label", tr);
      const fileIn = $<HTMLInputElement>("input[type=file]", tr);
      const offIn = $<HTMLInputElement>(".row-offset", tr);
      labelIn.addEventListener("input", () => (row.label = labelIn.value));
      offIn.addEventListener("input", () => {
        row.offset = offIn.value;
        try {
          parseAddress(offIn.value);
          offIn.classList.remove("invalid");
        } catch {
          offIn.classList.add("invalid");
        }
      });
      fileIn.addEventListener("change", () => {
        row.file = fileIn.files?.[0] ?? null;
        renderRows();
      });
      // Drop a file on a row to assign it to that row (several files: auto-assign by name).
      tr.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
        tr.classList.add("drag");
      });
      tr.addEventListener("dragleave", (e) => {
        if (!tr.contains(e.relatedTarget as Node)) tr.classList.remove("drag");
      });
      tr.addEventListener("drop", (e) => {
        e.preventDefault();
        e.stopPropagation();
        tr.classList.remove("drag");
        const files = [...(e.dataTransfer?.files ?? [])];
        if (files.length === 1) {
          row.file = files[0];
          renderRows();
        } else if (files.length > 1) assignByName(files);
      });
      $(".row-remove", tr).addEventListener("click", () => {
        if (row.file) row.file = null;
        else rows.splice(i, 1);
        renderRows();
      });
      rowsEl.appendChild(tr);
    });
    updateButton();
  }

  addBtn.addEventListener("click", () => {
    rows.push({ label: "Image", offset: "0x0", file: null });
    renderRows();
  });

  function assignByName(files: File[]) {
    for (const f of files) {
      const idx = classify(f.name);
      const def = DEFAULT_ROWS[idx];
      let row = rows.find((r) => r.label === def.label);
      if (!row) {
        row = { ...def };
        rows.push(row);
      }
      row.file = f;
    }
    renderRows();
  }

  bindDropZone($(".dropzone-separate", root), $<HTMLInputElement>("#esp-multi-input", root), assignByName);

  // Dropping on the table (outside a row) also auto-assigns by file name.
  const table = $(".image-table", root);
  table.addEventListener("dragover", (e) => {
    e.preventDefault();
    table.classList.add("drag");
  });
  table.addEventListener("dragleave", (e) => {
    if (!table.contains(e.relatedTarget as Node)) table.classList.remove("drag");
  });
  table.addEventListener("drop", (e) => {
    e.preventDefault();
    table.classList.remove("drag");
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length) assignByName(files);
  });

  bindDropZone($(".dropzone-merged", root), $<HTMLInputElement>("#esp-merged-input", root), (files) => {
    mergedFile = files[0];
    mergedInfo.innerHTML = `<div class="file-name">${escapeHtml(mergedFile.name)}</div><div class="file-meta">${formatSize(mergedFile.size)}</div>`;
    updateButton();
  });

  for (const m of modeInputs) {
    m.addEventListener("change", () => {
      separatePane.hidden = mode() !== "separate";
      mergedPane.hidden = mode() !== "merged";
      updateButton();
    });
  }

  baudSel.addEventListener("change", () => {
    baudCustom.hidden = baudSel.value !== "custom";
    if (!baudCustom.hidden) baudCustom.focus();
  });

  clearBtn.addEventListener("click", () => log.clear());
  renderRows();

  const modeBtn = $<HTMLButtonElement>(".btn-esp-mode", root);
  modeBtn.addEventListener("click", () =>
    runExclusive([modeBtn, btn, addBtn], async () => {
      log.clear();
      progress.reset();
      try {
        await selectEspMode(log);
      } catch (e) {
        log.error("✖ " + errorMessage(e));
      }
    }),
  );

  btn.addEventListener("click", () =>
    runExclusive([modeBtn, btn, addBtn], async () => {
      log.clear();
      progress.reset();
      try {
        const baud = baudSel.value === "custom" ? parseInt(baudCustom.value, 10) : parseInt(baudSel.value, 10);
        if (!Number.isFinite(baud) || baud < 9600) throw new Error("Invalid baud rate");

        let images: { name: string; address: number; data: Uint8Array }[];
        if (source() === "official") {
          const entry = selected();
          if (!entry) return;
          log.info(`Firmware: ${entry.label} ${versionText(entry)} for e-puck ${entry.hardware.replace("-", " / ")}`);
          const files = await downloadAll(
            entry.images.map((i) => i.file),
            (f) => progress.set("Downloading", f),
          );
          images = [];
          for (let i = 0; i < files.length; i++) {
            images.push({
              name: files[i].name,
              address: parseAddress(entry.images[i].offset),
              data: new Uint8Array(await files[i].arrayBuffer()),
            });
          }
        } else if (mode() === "merged") {
          images = [
            { name: mergedFile!.name, address: parseAddress(mergedOffset.value), data: new Uint8Array(await mergedFile!.arrayBuffer()) },
          ];
        } else {
          images = [];
          for (const r of rows.filter((r) => r.file)) {
            images.push({ name: r.file!.name, address: parseAddress(r.offset), data: new Uint8Array(await r.file!.arrayBuffer()) });
          }
          if (rows.some((r) => !r.file)) log.warn("Some image rows have no file and will be skipped");
        }
        images.sort((a, b) => a.address - b.address);
        for (let i = 1; i < images.length; i++) {
          if (images[i - 1].address + images[i - 1].data.length > images[i].address) {
            throw new Error(`Images "${images[i - 1].name}" and "${images[i].name}" overlap`);
          }
        }

        await flash(images, log, progress, {
          baud,
          flashMode: flashMode.value as FlashModeValues,
          flashFreq: flashFreq.value as FlashFreqValues,
          flashSize: flashSize.value as FlashSizeValues,
          eraseAll: eraseAll.checked,
          verify: verify.checked,
          tool: (toolSel?.value ?? "rom") as EspTool,
          trace: trace.checked,
          blockPause: Math.max(0, parseInt(blockPause.value, 10) || 0),
        });
      } catch (e) {
        progress.fail("Failed");
        log.error("✖ " + errorMessage(e));
      }
    }),
  );
}

interface FlashSettings {
  baud: number;
  flashMode: FlashModeValues;
  flashFreq: FlashFreqValues;
  flashSize: FlashSizeValues;
  eraseAll: boolean;
  verify: boolean;
  tool: EspTool;
  trace: boolean;
  /** Pause after each flash block, in ms. */
  blockPause: number;
}

/*
 * ESP32 reset through the e-puck2 programmer. Its firmware drives the ESP32 from the "Serial Monitor"
 * control lines: EN = not RTS; GPIO0 goes low (download mode) once DTR and RTS are both set, and stays
 * low until DTR is cleared. So the ESP32 enters download mode with the esptool.py classic sequence,
 * one line at a time: (DTR,RTS) = (0,1) reset, (1,1) select download mode, (1,0) run, (0,0) release.
 *
 * esptool-js 0.7 sets both lines in one call instead. On Linux that still yields the (1,1) step,
 * but on Windows the usbser.sys driver sends the RTS change only with the next DTR change, so the
 * ESP32 restarts in normal mode and the connection fails ("Failed to connect with the device").
 * Transport.setRTS() repeats DTR after RTS, which forces usbser.sys to send each step.
 */
class EpuckClassicReset extends ClassicReset {
  async reset() {
    await this.transport.setDTR(false);
    await this.transport.setRTS(true); // (0,1): EN low
    await sleep(100);
    await this.transport.setDTR(true); // (1,1): GPIO0 low
    await this.transport.setRTS(false); // (1,0): EN high, the ESP32 starts in download mode
    await sleep(this.resetDelay);
    await this.transport.setDTR(false); // (0,0): GPIO0 released
  }
}

/** Reset into the application: EN pulse with DTR (GPIO0) cleared. */
class EpuckHardReset extends HardReset {
  async reset() {
    await this.transport.setDTR(false);
    await this.transport.setRTS(true); // (0,1): EN low, GPIO0 high
    await sleep(100);
    await this.transport.setRTS(false); // (0,0): the ESP32 starts the application
  }
}

/*
 * The programmer connects its second USB port ("Serial Monitor") to one of three functions, chosen with
 * "monitor select_mode" on the GDB Server port and kept across power cycles:
 *   1 = serial monitor of the main processor, 2 = ESP32 (programming and serial monitor),
 *   3 = ASEBA CAN-USB translator.
 * Only in mode 2 does the ESP32 receive what this page sends; in the other modes it never answers.
 * Programmer firmwares from 2025 (branch e-puck-2.0_E_V2.2) add mode 0 = ESP32 with the bridge at 115200
 * baud; 1-3 keep the same meaning (2 = ESP32 at 230400), so select_mode 2 is right for every version.
 */
const PROGRAMMER_MODES: Record<string, string> = {
  "0": "ESP32 with the bridge at 115200 baud",
  "1": "serial monitor of the main processor",
  "2": "ESP32",
  "3": "ASEBA CAN-USB translator",
};

/** Switch the programmer's second port to the ESP32 (mode 2), through the GDB Server port. */
async function selectEspMode(log: Logger) {
  if (!("serial" in navigator)) throw new Error("Web Serial is not available in this browser");
  log.info("Select the “GDB Server” port of the e-puck2 programmer (the first of the two ports)…");
  const port = await withPortHint(
    "Choose the <strong>GDB Server</strong> port: usually the <strong>first</strong> e-puck2 port in the list.",
    () => navigator.serial.requestPort({ filters: [PROGRAMMER_FILTER] }),
  );
  const gdb = new GdbClient(port);
  await gdb.open();
  try {
    let reply: string;
    try {
      reply = await gdb.monitor("get_mode", 3000);
    } catch (e) {
      if (e instanceof TimeoutError) {
        throw new Error("No answer from the GDB server. Select the GDB Server port (the first of the two e-puck2 ports).");
      }
      if (/not supported/i.test(errorMessage(e))) {
        log.info("This programmer firmware has no modes: its second port is always connected to the ESP32.");
        return;
      }
      throw e;
    }
    const mode = /mode\s*(\d)/i.exec(reply)?.[1];
    if (mode === "2") {
      log.ok("✔ The programmer is already in ESP32 mode (mode 2): click Program ESP32.");
      return;
    }
    log.info(`The programmer is in mode ${mode ?? "?"} (${PROGRAMMER_MODES[mode ?? ""] ?? reply.trim()}).`);
    const res = await gdb.monitor("select_mode 2", 3000);
    if (!/mode 2/i.test(res)) throw new Error(`Unexpected answer: ${res.trim()}`);
    log.ok("✔ Switched to ESP32 mode (mode 2): click Program ESP32.");
    log.dim(
      "The programmer keeps this mode when switched off. To use Aseba over USB again, it must be set back to " +
        "mode 3 (monitor select_mode 3 from GDB).",
    );
  } finally {
    await gdb.close();
  }
}

const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * Upload and start the older ESP32 flasher stub (esptool v3 generation, taken from esp-web-flasher)
 * with esptool-js. The stub bundled with esptool-js does not start through the e-puck2 bridge
 * (its "OHAI" greeting arrives garbled), while esptool.py with this older stub works.
 */
async function runLegacyStub(loader: ESPLoader) {
  const block = loader.ESP_RAM_BLOCK;
  for (const [b64, start] of [
    [legacyStub.text, legacyStub.text_start],
    [legacyStub.data, legacyStub.data_start],
  ] as [string, number][]) {
    const data = fromBase64(b64);
    const blocks = Math.ceil(data.length / block);
    await loader.memBegin(data.length, blocks, block, start);
    for (let seq = 0; seq < blocks; seq++) await loader.memBlock(data.slice(seq * block, (seq + 1) * block), seq);
  }
  await loader.memFinish(legacyStub.entry);
  const greeting = String.fromCharCode(...(await loader.transport.read(3000)));
  if (greeting !== "OHAI") throw new Error(`unexpected answer "${greeting}"`);
  loader.IS_STUB = true;
  loader.FLASH_WRITE_SIZE = 0x4000;
}

const UART0_CLKDIV = 0x3ff40014;
const BLOCK_TIMEOUT = 10000;
const ESP_CHANGE_BAUDRATE = 0x0f;

/**
 * Sets the ESP32 UART to the exact rate of the programmer's bridge.
 *
 * The bridge between the USB port and the ESP32 runs at a rate fixed by the programmer mode and ignores
 * the rate requested by the host, so only the ESP32 side is changed: ESPLoader.changeBaud() would also
 * close and reopen the serial port, and opening the port raises RTS, which resets the ESP32 with the
 * 2026 programmer firmware (EN follows RTS). The ROM auto-detected rate is a few % off (e.g. ≈223 kbaud
 * for 230400): setting the exact value makes the link more reliable.
 */
async function setBridgeBaud(loader: ESPLoader, transport: Transport, log: Logger, baud: number, lineBaud: number) {
  if (!lineBaud) {
    log.dim("Line speed unknown: the ESP32 keeps the rate detected by its ROM");
    return;
  }
  if (Math.abs(lineBaud - baud) / baud > 0.1) {
    log.dim(
      `The programmer's bridge runs at ≈${lineBaud} baud: the ESP32 keeps that rate (${baud} baud cannot be used ` +
        "through the bridge)",
    );
    return;
  }
  const pkt = new Uint8Array(8);
  const dv = new DataView(pkt.buffer);
  dv.setUint32(0, baud, true);
  dv.setUint32(4, loader.IS_STUB ? ROM_BAUD : 0, true);
  await loader.checkCommand("change baud rate", ESP_CHANGE_BAUDRATE, pkt);
  await sleep(50);
  await transport.drainInput();
  try {
    const div = (await loader.readReg(UART0_CLKDIV)) & 0xfffff;
    log.dim(`ESP32 UART set to ${baud} baud (UART divider ${div}), serial port kept open`);
  } catch {
    // Should not happen (same nominal rate): start again with the rate detected by the ROM.
    log.warn(`The ESP32 does not answer at exactly ${baud} baud: reconnecting at the rate detected by its ROM…`);
    await loader.detectChip("default_reset");
  }
}

/**
 * Same as ESPLoader.main(), adapted to the e-puck2 serial bridge. Returns the flash size to use
 * (e.g. "8MB"), or the requested value if it cannot be determined.
 */
async function connectLoader(
  loader: ESPLoader,
  transport: Transport,
  log: Logger,
  useLegacyStub: boolean,
  baud: number,
  flashSize: FlashSizeValues,
): Promise<FlashSizeValues> {
  // Sometimes (e.g. when programming twice in a row) the ESP32 does not answer after the reset.
  // Closing and reopening the serial port, after a pause, often brings it back: try a few times
  // before giving up.
  const CONNECT_TRIES = 3;
  for (let i = 1; ; i++) {
    try {
      await loader.detectChip("default_reset");
      break;
    } catch (e) {
      if (!/Failed to connect/i.test(errorMessage(e))) throw e;
      if (i >= CONNECT_TRIES) {
        throw new Error(
          "The ESP32 does not answer. Try, in this order, then click Program ESP32 again:\n" +
            "  1. check that you selected the Serial Monitor port (usually the second e-puck2 port);\n" +
            "  2. turn the robot off, unplug the USB cable, turn the robot on and plug the cable back in;\n" +
            "  3. click “Switch the programmer to ESP32 mode” (under “If programming fails”).",
        );
      }
      log.warn(`The ESP32 did not answer: closing and reopening the serial port (try ${i + 1} of ${CONNECT_TRIES})…`);
      try {
        await transport.disconnect();
      } catch {
        /* ignore */
      }
      await sleep(1500);
    }
  }
  const chip = loader.chip;
  if (!/^ESP32$/.test(chip.CHIP_NAME)) log.warn(`Expected an ESP32, found ${chip.CHIP_NAME}`);

  let lineBaud = 0;
  if (!loader.secureDownloadMode) {
    loader.info("Chip is " + (await chip.getChipDescription(loader)));
    loader.info("Features: " + (await chip.getChipFeatures(loader)));
    loader.info("MAC: " + (await chip.readMac(loader)));
    if (chip.CHIP_NAME === "ESP32") {
      // The ROM auto-detects the line speed and stores the UART divider (40 MHz crystal on the
      // e-puck2). This is the rate of the programmer's bridge, set by its mode (115200 or 230400).
      const div = (await loader.readReg(UART0_CLKDIV)) & 0xfffff;
      if (div > 0) {
        lineBaud = Math.round(40e6 / div);
        log.dim(`ROM measured the serial line at ≈${lineBaud} baud (UART divider ${div})`);
      }
    }
  }

  if (useLegacyStub) {
    try {
      await runLegacyStub(loader);
      log.info("Legacy flasher stub running (esptool v3 generation)");
    } catch (e) {
      log.warn(`Legacy flasher stub did not start (${errorMessage(e)}). Falling back to the ROM loader…`);
      try {
        await transport.disconnect();
      } catch {
        /* ignore */
      }
      await sleep(200);
      loader.IS_STUB = false;
      await loader.connect("default_reset", 7, false);
      log.info("Connected to the ROM loader (no stub)");
    }
  } else {
    log.info("Using the ROM loader (no stub)");
  }

  await setBridgeBaud(loader, transport, log, baud, lineBaud);

  if (!loader.IS_STUB) {
    // The ROM loader does not enable the SPI flash by itself (esptool.py --no-stub does the same).
    // The ESP32 ROM expects 8 bytes (hspi_arg + is_legacy), esptool-js only sends the 4-byte stub form.
    log.dim("Enabling default SPI flash mode…");
    await loader.checkCommand("configure SPI flash pins", loader.ESP_SPI_ATTACH, new Uint8Array(8));
    // The ROM accepts 1 KB flash blocks (esptool.py ESP32ROM.FLASH_WRITE_SIZE); esptool-js
    // always uses the stub size (16 KB), which the ROM rejects with status 1,5.
    loader.FLASH_WRITE_SIZE = 0x400;
    // The ROM rejects a block it has already received (status 1,5). esptool-js resends a block when
    // its answer comes late, and the late error is then read as the answer to the next command
    // ("unsupported command error"): send each block once; a failed part is written again whole.
    loader.WRITE_BLOCK_ATTEMPTS = 1;
    // The ROM answers SPI_FLASH_MD5 with 32 ASCII hex characters (the stub with 16 raw bytes);
    // esptool-js hex-encodes both, so decode the ROM form back, like esptool.py does.
    const md5sum = loader.flashMd5sum.bind(loader);
    loader.flashMd5sum = async (addr: number, size: number) => {
      const res = await md5sum(addr, size);
      if (loader.IS_STUB || res.length !== 64) return res;
      const ascii = res.replace(/../g, (h) => String.fromCharCode(parseInt(h, 16)));
      return /^[0-9a-f]{32}$/i.test(ascii) ? ascii.toLowerCase() : res;
    };
  }

  const flashId = await loader.readFlashId();
  loader.info("Flash ID: " + flashId.toString(16));
  if (flashId === 0xffffff || flashId === 0) throw new Error("Cannot communicate with the flash chip");

  // The loader assumes a 2 MB flash and the ROM refuses to erase beyond it (status 1,6), so tell
  // it the real size like esptool.py flash_set_parameters(): SPI_SET_PARAMS with
  // id, total size, 64 KB block, 4 KB sector, 256 B page, status mask 0xFFFF.
  let sizeBytes = 0;
  const chosen = /^(\d+)MB$/.exec(flashSize);
  if (chosen) sizeBytes = parseInt(chosen[1], 10) * 1024 * 1024;
  else {
    const sizeId = (flashId >> 16) & 0xff; // e.g. 0x17 -> 8 MB
    if (sizeId >= 0x12 && sizeId <= 0x1a) sizeBytes = 2 ** sizeId;
  }
  if (!sizeBytes) {
    log.warn("Unknown flash size: the loader may refuse to write beyond 2 MB");
    return flashSize;
  }
  const params = new Uint8Array(24);
  const dv = new DataView(params.buffer);
  [0, sizeBytes, 0x10000, 0x1000, 0x100, 0xffff].forEach((v, i) => dv.setUint32(i * 4, v, true));
  await loader.checkCommand("set SPI params", 0x0b, params);
  const size = `${sizeBytes / (1024 * 1024)}MB` as FlashSizeValues;
  log.dim(`Flash size: ${sizeBytes / (1024 * 1024)} MB`);
  return size;
}

/**
 * Erases the whole flash with the ROM loader (no flasher stub).
 *
 * The ROM has no "erase flash" command, but FLASH_BEGIN erases the region it is given before the data
 * is sent (esptool.py --no-stub relies on the same), so a FLASH_BEGIN for the whole chip from address 0
 * erases everything; the image parts are then written with their own FLASH_DEFL_BEGIN. Needed e.g.
 * when the MicroPython file system left by another firmware is corrupted.
 */
async function eraseFlashRom(loader: ESPLoader, flashSize: FlashSizeValues, log: Logger, progress: Progress) {
  const m = /^(\d+)MB$/.exec(flashSize);
  if (!m) {
    log.warn("Flash size unknown: the entire flash cannot be erased, only the image areas are erased");
    return;
  }
  const mb = parseInt(m[1], 10);
  log.info(`Erasing the entire flash (${mb} MB)…`);
  const t0 = performance.now();
  const tick = window.setInterval(
    () => progress.set(`Erasing the flash (${Math.round((performance.now() - t0) / 1000)} s)`, 0),
    1000,
  );
  progress.set("Erasing the flash", 0);
  try {
    // FLASH_BEGIN as esptool.py sends it to the ESP32 ROM: erase size, number of blocks, block size, offset.
    // ESPLoader.flashBegin() adds a fifth word (encrypted flag of the newer chips) that the ESP32 ROM
    // rejects with status 1,5. Timeout from esptool: 30 s per MB.
    const size = mb * 1024 * 1024;
    const pkt = new Uint8Array(16);
    const dv = new DataView(pkt.buffer);
    [size, Math.ceil(size / loader.FLASH_WRITE_SIZE), loader.FLASH_WRITE_SIZE, 0].forEach((v, i) =>
      dv.setUint32(i * 4, v, true),
    );
    await loader.checkCommand("erase the entire flash", loader.ESP_FLASH_BEGIN, pkt, undefined, undefined, mb * 30000);
  } finally {
    clearInterval(tick);
  }
  log.ok(`Flash erased in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
}

async function flash(
  images: { name: string; address: number; data: Uint8Array }[],
  log: Logger,
  progress: Progress,
  opt: FlashSettings,
) {
  if (!("serial" in navigator)) throw new Error("Web Serial is not available in this browser");

  // if (opt.tool === "tasmota") {
  //   log.info("Tool: tasmota-webserial-esptool 9.4.2 (Jason2866)");
  //   await flashWithTasmota(images, log, progress, {
  //     filter: PROGRAMMER_FILTER,
  //     baud: opt.baud,
  //     eraseAll: opt.eraseAll,
  //     verify: opt.verify,
  //     trace: opt.trace,
  //     blockPause: opt.blockPause,
  //   });
  //   progress.done("Done");
  //   log.ok("✔ ESP32 programmed successfully");
  //   return;
  // }
  //
  // if (opt.tool === "esp-web-flasher") {
  //   log.info("Tool: esp-web-flasher 5.1.5 (Nabu Casa), legacy flasher stub");
  //   await flashWithEspWebFlasher(images, log, progress, {
  //     filter: PROGRAMMER_FILTER,
  //     baud: opt.baud,
  //     eraseAll: opt.eraseAll,
  //     verify: opt.verify,
  //     trace: opt.trace,
  //     blockPause: opt.blockPause,
  //   });
  //   progress.done("Done");
  //   log.ok("✔ ESP32 programmed successfully");
  //   return;
  // }

  log.info(
    opt.tool === "legacy-stub"
      ? "Tool: esptool-js with the legacy flasher stub (esptool v3 generation)"
      : "Tool: esptool-js with the ESP32 ROM loader",
  );

  log.info("Select the “Serial Monitor” port of the e-puck2 programmer…");
  const port = await withPortHint(
    "Choose the <strong>Serial Monitor</strong> port: usually the <strong>second</strong> e-puck2 port in the list.",
    () => navigator.serial.requestPort({ filters: [PROGRAMMER_FILTER] }),
  );
  const transport = new Transport(port, false);

  // While the parts are written, esptool-js per-part messages are summarised by this page
  // (unless the serial trace is on).
  let quiet = false;
  const QUIET = /^(Writing at 0x|Compressed |Took |Wrote |File  md5|Flash md5|Hash of data verified|Configuring flash size|Auto-detected Flash size|Detected flash size|Flash params set|Leaving\.\.\.)/;
  const terminal: IEspLoaderTerminal = {
    clean: () => log.clear(),
    writeLine: (d) => {
      if (!opt.trace && (d.startsWith("Writing at 0x") || (quiet && QUIET.test(d)))) return;
      log.dim(d);
    },
    write: (d) => {
      if (!quiet || opt.trace) log.write(d);
    },
  };

  const loader = new ESPLoader({
    transport,
    baudrate: opt.baud,
    romBaudrate: ROM_BAUD,
    terminal,
    debugLogging: false,
    resetConstructors: {
      classicReset: (t, delay) => new EpuckClassicReset(t, delay),
      hardReset: (t) => new EpuckHardReset(t),
    },
  });

  // Through the e-puck2 programmer bridge, sending the next block as soon as the previous one
  // is acknowledged makes the ROM loader receive a corrupted block (status 1,5) after a while.
  // A short pause after each block avoids it (with the serial trace on, the trace itself slowed
  // the host down enough).
  // Each block also waits at least 10 s for its answer (esptool-js: 3 s): a slow host (e.g. a busy
  // page) must not take a late answer for a lost block.
  {
    const pause = opt.blockPause;
    const deflBlock = loader.flashDeflBlock.bind(loader);
    const plainBlock = loader.flashBlock.bind(loader);
    loader.flashDeflBlock = async (data: Uint8Array, seq: number, timeout: number) => {
      await deflBlock(data, seq, Math.max(timeout, BLOCK_TIMEOUT));
      if (pause > 0) await sleep(pause);
    };
    loader.flashBlock = async (data: Uint8Array, seq: number, timeout: number) => {
      await plainBlock(data, seq, Math.max(timeout, BLOCK_TIMEOUT));
      if (pause > 0) await sleep(pause);
    };
  }

  if (opt.trace) {
    transport.tracing = true;
    transport.trace = (m: string) => log.dim("TRACE " + m);
  }

  try {
    progress.set("Connecting", 0);
    const connect = () => connectLoader(loader, transport, log, opt.tool === "legacy-stub", opt.baud, opt.flashSize);
    let flashSize = await connect();

    if (opt.eraseAll) {
      if (loader.IS_STUB) {
        log.info("Erasing the entire flash…");
        progress.set("Erasing", 0);
        await loader.eraseFlash();
      } else {
        await eraseFlashRom(loader, flashSize, log, progress);
      }
    }

    const parts = splitImages(images);
    for (const img of images) {
      const n = parts.filter((p) => p.name === img.name && p.address >= img.address && p.address < img.address + img.data.length).length;
      log.info(
        `  ${hex32(img.address)}  ${img.name} (${formatSize(img.data.length)})` +
          (n > 1 ? ` in ${n} parts of ${formatSize(PART_SIZE)}` : ""),
      );
    }
    if (!opt.verify) log.warn("Verification is off: corrupted parts may go unnoticed");

    const t0 = performance.now();
    quiet = true;
    const result = await writeParts({
      loader,
      parts,
      flash: {
        flashMode: opt.flashMode,
        flashFreq: opt.flashFreq,
        flashSize,
        compress: true,
        calculateMD5Hash: opt.verify ? md5 : undefined,
      },
      drain: () => transport.drainInput(),
      reconnect: async () => {
        quiet = false;
        log.info("Reconnecting to the ESP32…");
        try {
          await transport.disconnect();
        } catch {
          /* ignore */
        }
        await sleep(300);
        flashSize = await connect();
        quiet = true;
      },
      onProgress: (written, total, part) => progress.set(`Writing ${part.name}`, written / total),
      onPartDone: (part, index, count, ms) =>
        log.dim(
          `  ✓ ${String(index + 1).padStart(String(count).length)}/${count}  ${hex32(part.address)}  ` +
            `${part.name} ${formatSize(part.data.length)} in ${(ms / 1000).toFixed(1)} s` +
            (opt.verify ? ", MD5 ok" : ""),
        ),
      onRetry: (part, attempt, error, action) =>
        log.warn(
          `${hex32(part.address)}: ${error} — writing this part again` +
            (action === "reconnect" ? " after reconnecting" : "") +
            ` (retry ${attempt})`,
        ),
    });
    quiet = false;
    const secs = (performance.now() - t0) / 1000;
    const totalBytes = images.reduce((a, i) => a + i.data.length, 0);
    log.ok(
      `Wrote ${formatSize(totalBytes)} in ${secs.toFixed(0)} s` +
        (opt.verify ? ", every part verified (MD5)" : "") +
        (result.retries ? ` — ${result.retries} part(s) written again` : ""),
    );

    log.info("Resetting the ESP32 (hard reset)…");
    await loader.after("hard_reset");
    progress.done("Done");
    log.ok("✔ ESP32 programmed successfully");
  } finally {
    try {
      await transport.disconnect();
    } catch {
      /* ignore */
    }
  }
}
