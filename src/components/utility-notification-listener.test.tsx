import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  localDesktop: false,
  handler: null as ((note: unknown) => void) | null,
  toast: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: h.toast }))
vi.mock("@/lib/platform", () => ({
  isLocalDesktop: () => h.localDesktop,
  subscribe: async (_event: string, handler: (note: unknown) => void) => {
    h.handler = handler
    return () => {
      h.handler = null
    }
  },
}))
vi.mock("@/lib/transport", () => ({
  onActiveTransportChange: () => () => {},
}))

import { UtilityNotificationListener } from "./utility-notification-listener"

async function flush() {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}

beforeEach(() => {
  h.localDesktop = false
  h.handler = null
  h.toast.mockClear()
})

afterEach(() => {
  cleanup()
})

describe("UtilityNotificationListener", () => {
  it("shows a toast where no OS notification was posted", async () => {
    render(<UtilityNotificationListener />)
    await act(flush)
    h.handler?.({ title: "Build done", body: "Everything passed" })
    expect(h.toast).toHaveBeenCalledWith("Build done", {
      description: "Everything passed",
    })
  })

  it("stays quiet on a local desktop window that already posted natively", async () => {
    h.localDesktop = true
    render(<UtilityNotificationListener />)
    await act(flush)
    h.handler?.({ title: "Build done", body: "Everything passed" })
    expect(h.toast).not.toHaveBeenCalled()
  })
})
