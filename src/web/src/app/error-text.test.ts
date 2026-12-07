import { describe, expect, it } from "vitest";
import { RequestError } from "../data/client";
import { errorText } from "./error-text";

describe("errorText", () => {
  it("names network failures in Chinese whether the error or only its message arrives", () => {
    for (const error of [new TypeError("Failed to fetch"), "Failed to fetch", "NetworkError when attempting to fetch resource.", new TypeError("Load failed")]) {
      expect(errorText(error)).toBe("无法连接服务器，请检查网络后重试。");
    }
  });

  it("explains HTTP statuses that carried no application code", () => {
    expect(errorText(new RequestError("request_failed:503", undefined, 503))).toBe("服务暂时不可用（HTTP 503），请稍后重试；如持续出现请联系管理员。");
    expect(errorText("request_failed:404")).toBe("请求失败（HTTP 404），请刷新页面后重试。");
  });

  it("keeps specific codes, context texts and unknown codes ahead of the generic messages", () => {
    expect(errorText("issue_not_found")).toBe("工单不存在或已被删除。");
    expect(errorText("request_failed:502", { "request_failed:502": "网关错误" })).toBe("网关错误");
    expect(errorText(new TypeError("Failed to fetch"), undefined, "导入失败，请重试。")).toBe("导入失败，请重试。");
    expect(errorText("some_new_code")).toBe("some_new_code");
    // A programming error is not a network failure.
    expect(errorText(new TypeError("Cannot read properties of undefined"))).toBe("Cannot read properties of undefined");
  });
});
