/**
 * rinka test/legacy-macro-tests.ts: 既存29件(host部分はGoへ移行)の分割登録module。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildXpi, readCentralDirectory, verifyStored } from "../tools/build-xpi.ts";

export const registerLegacyMacroTests = (): void => {
  // ============ 9. xpi ビルド（依存ゼロの配布物 packager） ============

  test("xpi: build→central directory解釈→stored実byte一致（往復）", () => {
    const entries = [
      { name: "manifest.json", data: Buffer.from('{"a":1}', "utf8") },
      { name: "icons/icon.svg", data: Buffer.from("<svg/>", "utf8") },
    ];
    const xpi = buildXpi(entries);
    verifyStored(xpi, entries); // 壊れていればthrow
    const records = readCentralDirectory(xpi);
    assert.equal(records.length, 2);
    assert.equal(records[0].name, "manifest.json");
    assert.equal(records[1].name, "icons/icon.svg");
    // 大きめのデータでCRC/サイズ検査も実質的に踏む
    const big = Buffer.alloc(5000, 7);
    const xpi2 = buildXpi([{ name: "big.bin", data: big }]);
    verifyStored(xpi2, [{ name: "big.bin", data: big }]);
  });

  test("xpi: 検体が壊れていればverifyStoredが弾く（fail-closed）", () => {
    const entries = [{ name: "a.txt", data: Buffer.from("hello", "utf8") }];
    const xpi = buildXpi(entries);
    const broken = Buffer.from(xpi); // 複製してデータ部1byteを壊す（dataStart は central directory から実測）
    const rec = readCentralDirectory(broken)[0];
    const dataStart = rec.offset + 30 + "a.txt".length; // local header 30byte + name（extra無しを検証側契約として壊す）
    broken[dataStart] ^= 0xff;
    assert.throws(() => verifyStored(broken, entries), /検証NG/, "壊れた格納データは検証で弾く");
  });

};
