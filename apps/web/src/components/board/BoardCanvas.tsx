import "./excalidrawAssetPath";
import "@excalidraw/excalidraw/index.css";
import "./board.css";

import { Excalidraw, hashElementsVersion, MainMenu, restoreElements } from "@excalidraw/excalidraw";
import type { BoardElement } from "@t3tools/contracts/board";
import { boardElementId } from "@t3tools/shared/boardScene";
import { useRef, type ComponentProps } from "react";
import { useLocale } from "gt-react";

import { useTheme } from "~/hooks/useTheme";

type ExcalidrawProps = ComponentProps<typeof Excalidraw>;
export type BoardCanvasApi = Parameters<NonNullable<ExcalidrawProps["excalidrawAPI"]>>[0];
type SceneElements = ReturnType<BoardCanvasApi["getSceneElements"]>;

export interface BoardViewport {
  readonly scrollX: number;
  readonly scrollY: number;
  readonly zoom: number;
}

/** Excalidraw's own element types live inside the package; a board element is the same JSON. */
export const toSceneElements = (elements: ReadonlyArray<BoardElement>): SceneElements =>
  restoreElements(elements as unknown as SceneElements, null, {
    repairBindings: true,
  }) as unknown as SceneElements;

const toBoardElements = (elements: ReadonlyArray<unknown>): ReadonlyArray<BoardElement> =>
  elements as ReadonlyArray<BoardElement>;

// Excalidraw names its languages by region; it falls back to English for one it lacks.
const EXCALIDRAW_LANGUAGES: Record<string, string> = {
  de: "de-DE",
  es: "es-ES",
  fr: "fr-FR",
  ja: "ja-JP",
  ko: "ko-KR",
  pl: "pl-PL",
  "pt-BR": "pt-BR",
  ru: "ru-RU",
  sv: "sv-SE",
  zh: "zh-CN",
};

/**
 * One drawing. `backdrop` elements are drawn locked underneath and come back unchanged whatever
 * is done to them, which is how a reviewer draws over a version. The scene is read on mount: give
 * the component a key that names what it shows.
 */
export default function BoardCanvas({
  elements,
  backdrop = [],
  editable,
  strokeColor,
  viewport,
  onViewport,
  onElements,
  onReady,
}: {
  readonly elements: ReadonlyArray<BoardElement>;
  readonly backdrop?: ReadonlyArray<BoardElement>;
  readonly editable: boolean;
  readonly strokeColor?: string | undefined;
  /** Where to open, or null to fit the drawing: once to edit it, at every size to read it. */
  readonly viewport: BoardViewport | null;
  readonly onViewport: (viewport: BoardViewport) => void;
  readonly onElements?: ((elements: ReadonlyArray<BoardElement>) => void) | undefined;
  readonly onReady?: ((api: BoardCanvasApi) => void) | undefined;
}) {
  const locale = useLocale();
  const { resolvedTheme } = useTheme();
  const apiRef = useRef<BoardCanvasApi | null>(null);
  const backdropRef = useRef<SceneElements | null>(null);
  const lastHashRef = useRef<number | null>(null);
  const fittedSizeRef = useRef<string | null>(null);

  const handleChange: ExcalidrawProps["onChange"] = (scene, appState) => {
    const api = apiRef.current;
    const size = `${appState.width}x${appState.height}`;
    const fits = editable ? fittedSizeRef.current !== null : fittedSizeRef.current === size;
    if (viewport === null && !fits && api && appState.width > 0 && !appState.isLoading) {
      fittedSizeRef.current = size;
      if (scene.length > 0)
        api.scrollToContent(scene, { fitToViewport: true, viewportZoomFactor: 0.8, maxZoom: 1 });
    }
    const hash = hashElementsVersion(scene);
    if (lastHashRef.current === null) {
      lastHashRef.current = hash;
      const ids = new Set(backdrop.map(boardElementId));
      backdropRef.current = scene.filter((element) => ids.has(element.id));
      return;
    }
    // Not remembered as seen, so an edit refused while something is sent is reported afterwards.
    if (!editable || !onElements || lastHashRef.current === hash) return;
    lastHashRef.current = hash;
    const drawnUnder = backdropRef.current;
    if (api && drawnUnder && drawnUnder.length > 0) {
      const current = new Map(scene.map((element) => [element.id, element]));
      const intact = drawnUnder.every((element) => {
        const now = current.get(element.id);
        return now && !now.isDeleted && now.locked && now.version === element.version;
      });
      if (!intact) {
        const ids = new Set(drawnUnder.map((element) => element.id));
        const restored = [...drawnUnder, ...scene.filter((element) => !ids.has(element.id))];
        lastHashRef.current = hashElementsVersion(restored);
        api.updateScene({ elements: restored });
      }
    }
    onElements(toBoardElements(scene.filter((element) => !element.isDeleted)));
  };

  return (
    <div
      role="application"
      data-mesura-board
      data-key-passthrough
      data-pane-entry
      tabIndex={-1}
      className="absolute inset-0 outline-none"
    >
      <Excalidraw
        excalidrawAPI={(api) => {
          apiRef.current = api;
          onReady?.(api);
        }}
        initialData={() => ({
          elements: [
            ...toSceneElements(backdrop.map((element) => ({ ...element, locked: true }))),
            ...toSceneElements(elements),
          ],
          appState: {
            ...(strokeColor ? { currentItemStrokeColor: strokeColor } : {}),
            ...(viewport
              ? {
                  scrollX: viewport.scrollX,
                  scrollY: viewport.scrollY,
                  zoom: { value: viewport.zoom as never },
                }
              : {}),
          },
        })}
        viewModeEnabled={!editable}
        theme={resolvedTheme}
        langCode={EXCALIDRAW_LANGUAGES[locale] ?? "en"}
        aiEnabled={false}
        validateEmbeddable={false}
        onChange={handleChange}
        onScrollChange={(scrollX, scrollY, zoom) =>
          onViewport({ scrollX, scrollY, zoom: zoom.value })
        }
        UIOptions={{
          tools: { image: false },
          canvasActions: {
            changeViewBackgroundColor: false,
            clearCanvas: editable && backdrop.length === 0,
            loadScene: editable && backdrop.length === 0,
            saveToActiveFile: false,
            toggleTheme: false,
          },
        }}
      >
        <MainMenu>
          <MainMenu.DefaultItems.LoadScene />
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.ClearCanvas />
        </MainMenu>
      </Excalidraw>
    </div>
  );
}
