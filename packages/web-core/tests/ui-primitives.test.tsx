import { beforeAll, describe, expect, test } from "bun:test";
import { installDomTestEnvironment } from "./setup-dom.ts";

installDomTestEnvironment();

let rtl: typeof import("@testing-library/react/pure");
let userEventMod: typeof import("@testing-library/user-event");
let ui: typeof import("../src/ui/index.ts");
let avatarMod: typeof import("../src/components/AgentAvatar.tsx");

beforeAll(async () => {
  rtl = await import("@testing-library/react/pure");
  userEventMod = await import("@testing-library/user-event");
  ui = await import("../src/ui/index.ts");
  avatarMod = await import("../src/components/AgentAvatar.tsx");
});

describe("@agentx/web-core/ui primitives & AgentAvatar (TDD)", () => {
  test("cn merges conditional and conflicting Tailwind classes", () => {
    expect(ui.cn("px-2 py-1", false && "hidden", "px-4")).toBe("py-1 px-4");
  });

  test("Button renders variants, sizes, asChild, click handler, and disabled state", () => {
    let clicks = 0;
    const { getByRole, rerender } = rtl.render(
      <ui.Button
        variant="destructive"
        size="sm"
        onClick={() => {
          clicks += 1;
        }}
      >
        Delete
      </ui.Button>,
    );
    const btn = getByRole("button", { name: "Delete" });
    expect(btn.getAttribute("data-slot")).toBe("button");
    expect(btn.className).toContain("bg-destructive");
    rtl.fireEvent.click(btn);
    expect(clicks).toBe(1);

    rerender(
      <ui.Button asChild variant="outline" size="lg">
        <a href="#docs">Docs Link</a>
      </ui.Button>,
    );
    const link = getByRole("link", { name: "Docs Link" });
    expect(link.getAttribute("href")).toBe("#docs");
    expect(link.getAttribute("data-slot")).toBe("button");
  });

  test("Input, Textarea, Label, Select, Badge, Separator, Card render and accept input", () => {
    let selected = "one";
    const { getByLabelText, getByText, getByTestId } = rtl.render(
      <ui.Card data-testid="sample-card">
        <ui.CardHeader>
          <ui.CardTitle>Title</ui.CardTitle>
          <ui.CardDescription>Description</ui.CardDescription>
          <ui.CardAction>
            <ui.Badge variant="secondary">New</ui.Badge>
          </ui.CardAction>
        </ui.CardHeader>
        <ui.CardContent>
          <ui.Label htmlFor="name-input">Name</ui.Label>
          <ui.Input id="name-input" defaultValue="Agent" />
          <ui.Label htmlFor="notes-area">Notes</ui.Label>
          <ui.Textarea id="notes-area" defaultValue="Hello" />
          <ui.Separator orientation="horizontal" />
          <ui.Select
            aria-label="Choice"
            defaultValue="one"
            onChange={(e) => {
              selected = e.target.value;
            }}
          >
            <option value="one">One</option>
            <option value="two">Two</option>
          </ui.Select>
        </ui.CardContent>
        <ui.CardFooter>Footer</ui.CardFooter>
      </ui.Card>,
    );

    expect(getByTestId("sample-card").getAttribute("data-slot")).toBe("card");
    expect(getByText("Title").getAttribute("data-slot")).toBe("card-title");
    expect(getByText("Description").getAttribute("data-slot")).toBe("card-description");
    expect(getByText("New").getAttribute("data-slot")).toBe("badge");
    expect(getByText("Footer").getAttribute("data-slot")).toBe("card-footer");

    const input = getByLabelText("Name") as HTMLInputElement;
    rtl.fireEvent.change(input, { target: { value: "Bot" } });
    expect(input.value).toBe("Bot");

    const textarea = getByLabelText("Notes") as HTMLTextAreaElement;
    rtl.fireEvent.change(textarea, { target: { value: "Updated" } });
    expect(textarea.value).toBe("Updated");

    const select = getByLabelText("Choice") as HTMLSelectElement;
    rtl.fireEvent.change(select, { target: { value: "two" } });
    expect(selected).toBe("two");
  });

  test("Dialog opens on trigger click and closes via close button", async () => {
    const user = userEventMod.default.setup({ document });
    const { getByRole, queryByText } = rtl.render(
      <ui.Dialog>
        <ui.DialogTrigger asChild>
          <ui.Button>Open Modal</ui.Button>
        </ui.DialogTrigger>
        <ui.DialogContent>
          <ui.DialogHeader>
            <ui.DialogTitle>Modal Title</ui.DialogTitle>
            <ui.DialogDescription>Modal Body</ui.DialogDescription>
          </ui.DialogHeader>
          <ui.DialogFooter>
            <ui.DialogClose asChild>
              <ui.Button variant="outline">Dismiss</ui.Button>
            </ui.DialogClose>
          </ui.DialogFooter>
        </ui.DialogContent>
      </ui.Dialog>,
    );

    expect(queryByText("Modal Title")).toBeNull();
    await user.click(getByRole("button", { name: "Open Modal" }));
    expect(queryByText("Modal Title")).not.toBeNull();
    expect(queryByText("Modal Body")).not.toBeNull();

    await user.click(getByRole("button", { name: "Dismiss" }));
    expect(queryByText("Modal Title")).toBeNull();
  });

  test("Tabs switches active tab content when controlled or clicked", async () => {
    const user = userEventMod.default.setup({ document });
    const { getByRole, queryByText } = rtl.render(
      <ui.Tabs defaultValue="tab-a">
        <ui.TabsList>
          <ui.TabsTrigger value="tab-a">Tab A</ui.TabsTrigger>
          <ui.TabsTrigger value="tab-b">Tab B</ui.TabsTrigger>
        </ui.TabsList>
        <ui.TabsContent value="tab-a">Panel A</ui.TabsContent>
        <ui.TabsContent value="tab-b">Panel B</ui.TabsContent>
      </ui.Tabs>,
    );

    expect(queryByText("Panel A")).not.toBeNull();
    const tabB = getByRole("tab", { name: "Tab B" });
    await user.click(tabB);
    expect(queryByText("Panel B")).not.toBeNull();
  });

  test("Switch, Slider, Toggle, ToggleGroup, and Collapsible handle interactions", () => {
    let switchVal = false;
    let toggleVal = false;
    let groupVal = "left";

    const { getByRole, queryByText } = rtl.render(
      <div>
        <ui.Switch
          aria-label="Enable feature"
          checked={switchVal}
          onCheckedChange={(checked) => {
            switchVal = checked;
          }}
        />
        <ui.Slider defaultValue={[25]} max={100} aria-label="Volume" />
        <ui.Toggle
          aria-label="Bold"
          pressed={toggleVal}
          onPressedChange={(pressed) => {
            toggleVal = pressed;
          }}
        >
          B
        </ui.Toggle>
        <ui.ToggleGroup
          type="single"
          value={groupVal}
          onValueChange={(val) => {
            if (val) groupVal = val;
          }}
        >
          <ui.ToggleGroupItem value="left" aria-label="Left">
            L
          </ui.ToggleGroupItem>
          <ui.ToggleGroupItem value="right" aria-label="Right">
            R
          </ui.ToggleGroupItem>
        </ui.ToggleGroup>
        <ui.Collapsible>
          <ui.CollapsibleTrigger asChild>
            <ui.Button>Toggle Details</ui.Button>
          </ui.CollapsibleTrigger>
          <ui.CollapsibleContent>Hidden Details</ui.CollapsibleContent>
        </ui.Collapsible>
      </div>,
    );

    rtl.fireEvent.click(getByRole("switch", { name: "Enable feature" }));
    expect(switchVal).toBe(true);

    rtl.fireEvent.click(getByRole("button", { name: "Bold" }));
    expect(toggleVal).toBe(true);

    rtl.fireEvent.click(getByRole("radio", { name: "Right" }));
    expect(groupVal).toBe("right");

    expect(queryByText("Hidden Details")).toBeNull();
    rtl.fireEvent.click(getByRole("button", { name: "Toggle Details" }));
    expect(queryByText("Hidden Details")).not.toBeNull();
  });

  test("ScrollArea, Tooltip, ContextMenu, and Avatar render cleanly", async () => {
    const user = userEventMod.default.setup({ document });
    const { getByText, queryByText } = rtl.render(
      <ui.TooltipProvider>
        <ui.ScrollArea orientation="both" className="h-20 w-20">
          <div>Scrollable Content</div>
        </ui.ScrollArea>
        <ui.Tooltip>
          <ui.TooltipTrigger asChild>
            <ui.Button>Hover Me</ui.Button>
          </ui.TooltipTrigger>
          <ui.TooltipContent>Tooltip Info</ui.TooltipContent>
        </ui.Tooltip>
        <ui.ContextMenu>
          <ui.ContextMenuTrigger>
            <div>Right Click Area</div>
          </ui.ContextMenuTrigger>
          <ui.ContextMenuContent>
            <ui.ContextMenuItem>Rename</ui.ContextMenuItem>
            <ui.ContextMenuSeparator />
            <ui.ContextMenuItem variant="destructive">Delete Item</ui.ContextMenuItem>
          </ui.ContextMenuContent>
        </ui.ContextMenu>
        <ui.Avatar>
          <ui.AvatarImage src="" alt="User" />
          <ui.AvatarFallback>AX</ui.AvatarFallback>
        </ui.Avatar>
      </ui.TooltipProvider>,
    );

    expect(getByText("Scrollable Content")).toBeDefined();
    expect(getByText("AX")).toBeDefined();
    await user.pointer({ keys: "[MouseRight]", target: getByText("Right Click Area") });
    expect(queryByText("Rename")).not.toBeNull();
    expect(queryByText("Delete Item")).not.toBeNull();
  });

  test("AgentAvatar resolves kind colors and custom emoji avatars from localStorage", () => {
    expect(avatarMod.agentKindColor("codex")).toContain("145");
    expect(avatarMod.agentKindColor("claude")).toContain("50");
    expect(avatarMod.agentKindColor("pi")).toContain("290");
    expect(avatarMod.agentKindColor("agy")).toContain("245");
    expect(avatarMod.agentKindColor("unknown")).toBe("bg-primary");

    localStorage.setItem("agentx.agent_avatars", "{bad-json");
    expect(avatarMod.getAgentAvatar("agt_1")).toBeNull();
    localStorage.removeItem("agentx.agent_avatars");
    expect(avatarMod.getAgentAvatar("agt_1")).toBeNull();
    avatarMod.setAgentAvatar("agt_1", { emoji: "🦊", color: avatarMod.AVATAR_COLORS[1] ?? "" });
    expect(avatarMod.getAgentAvatar("agt_1")?.emoji).toBe("🦊");

    const { getByText, rerender } = rtl.render(
      <avatarMod.AgentAvatar agentID="agt_1" kind="claude" size="sm" />,
    );
    expect(getByText("🦊")).toBeDefined();

    avatarMod.setAgentAvatar("agt_1", null);
    localStorage.setItem("agentx.agent_avatars", "{bad-json");
    expect(avatarMod.getAgentAvatar("agt_1")).toBeNull();
    localStorage.removeItem("agentx.agent_avatars");
    expect(avatarMod.getAgentAvatar("agt_1")).toBeNull();
    rerender(<avatarMod.AgentAvatar agentID="agt_1" kind="codex" size="lg" />);
    expect(document.querySelector("svg")).not.toBeNull();
  });

  test("ensureAgentXSharedRuntimeReady populates window.__AGENTX_SHARED__.ui and webEventHub", async () => {
    const { ensureAgentXSharedRuntimeReady, registerAgentXSharedUi } = await import(
      "../src/plugins/externalLoader.ts"
    );
    await ensureAgentXSharedRuntimeReady();
    expect(window.__AGENTX_SHARED__?.ui?.Button).toBe(ui.Button);
    expect(window.__AGENTX_SHARED__?.ui?.AgentAvatar).toBe(avatarMod.AgentAvatar);
    expect(window.__AGENTX_SHARED__?.webEventHub?.emitWebAction).toBeDefined();

    const customUi = { ...ui, AgentAvatar: avatarMod.AgentAvatar };
    registerAgentXSharedUi(customUi);
    expect(window.__AGENTX_SHARED__?.ui).toBe(customUi);
  });
});
