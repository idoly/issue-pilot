import { describe, expect, it, vi } from "vitest";

import { attachmentDisplayName, fileSize, relativeTime, thinkingLevelLabel, typeLabel, workModeLabel } from "./model";

describe("workspace display values", () => {
  it("formats file sizes without an external editor URL", () => {
    expect(fileSize(512)).toBe("512 B");
    expect(fileSize(2048)).toBe("2.0 KB");
    expect(fileSize(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("formats recent timestamps", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T00:00:00.000Z"));
    expect(relativeTime("2026-08-14T23:55:00.000Z")).toBe("5 分钟前");
    vi.useRealTimers();
  });
});

describe("Issue kinds", () => {
  it("uses one kind vocabulary and names a work mode by its environment and kind", () => {
    expect(typeLabel).toEqual({ smart_analysis: "分析", defect_fix: "缺陷修复", feature_development: "功能开发" });
    expect(workModeLabel).toEqual({
      production_analysis: "正式 · 分析",
      test_analysis: "测试 · 分析",
      development_fix: "开发 · 缺陷修复",
      development_feature: "开发 · 功能开发",
    });
  });
});

describe("thinkingLevelLabel", () => {
  it("names known levels in Chinese and shows unknown ones as sent", () => {
    expect(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(thinkingLevelLabel)).toEqual(["关闭", "最低", "低", "中", "高", "很高", "最高"]);
    expect(thinkingLevelLabel("ultra")).toBe("ultra");
    expect(thinkingLevelLabel("toString")).toBe("toString");
  });
});

describe("attachmentDisplayName", () => {
  it("labels opaque hash-named images by position and keeps every other name", () => {
    expect(attachmentDisplayName("0123456789abcdef01234567.png", true, 2)).toBe("图片附件 2");
    expect(attachmentDisplayName("0123456789ABCDEF0123456789abcdef.JPEG", true, 1)).toBe("图片附件 1");
    expect(attachmentDisplayName("0123456789abcdef0123456.png", true, 1)).toBe("0123456789abcdef0123456.png");
    expect(attachmentDisplayName("0123456789abcdef01234567.png", false, 1)).toBe("0123456789abcdef01234567.png");
    expect(attachmentDisplayName("screenshot-0123456789abcdef01234567.png", true, 1)).toBe("screenshot-0123456789abcdef01234567.png");
    expect(attachmentDisplayName("0123456789abcdef01234567", true, 1)).toBe("0123456789abcdef01234567");
  });
});
