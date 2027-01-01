import { describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { elementHtml } from "@flowcms/shared/elements";
import { EDIT_ELEMENT_EVENT } from "@/lib/elements";
import { richTextExtensions } from "@/lib/tiptap";
import { ElementMenu } from "./RichToolbarMenus";

vi.mock("@/lib/api", () => ({
    api: vi.fn(async (path: string) => (path === "/element-templates/tpl1" ? { id: "tpl1", name: "Saved", values: { preset: "builder", config: {} }, pages: 1 } : [])),
    uploadFile: vi.fn(),
    mediaUrl: (u: string) => u,
    ApiError: class extends Error {},
}));
vi.mock("@/lib/useAi", () => ({ runAi: vi.fn(), aiErrorMessage: () => "" }));
vi.mock("@/lib/useWorkspace", () => ({ useWorkspace: () => ({ siteUrl: "https://example.com" }) }));
vi.mock("@/components/ui/MediaPicker", () => ({ default: () => null }));
vi.mock("@/components/providers/LicenseProvider", () => ({ usePlanIfAny: () => ({ has: () => true }) }));
vi.mock("@/components/providers/ConfirmProvider", () => ({ confirm: vi.fn(async () => true), notice: vi.fn() }));

const values = { preset: "builder", config: {} };
const choice = { kind: "Large" };

async function editAndSave(templateId: string | undefined, button: string) {
    const stored = elementHtml("calculator", values, templateId, choice);
    const editor = new Editor({ extensions: richTextExtensions(""), content: stored });
    const view = render(<ElementMenu editor={editor} iconClass="" />);
    await act(async () => void window.dispatchEvent(new CustomEvent(EDIT_ELEMENT_EVENT, { detail: { editor, pos: 0 } })));
    fireEvent.click(await screen.findByRole("button", { name: button }));
    await waitFor(() => expect(screen.queryByRole("button", { name: button })).toBeNull());
    expect(editor.state.doc.child(0).attrs.open).toBe(JSON.stringify(choice));
    expect(editor.getHTML()).toContain(stored);
    view.unmount();
    editor.destroy();
}

describe("editing an element", () => {
    it("keeps the opening choice of an unlinked calculator", () => editAndSave(undefined, "Save element"));
    it("keeps the opening choice of a linked calculator", () => editAndSave("tpl1", "Save to template"));
});
