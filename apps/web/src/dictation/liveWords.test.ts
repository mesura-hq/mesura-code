import { Schema } from "@tiptap/pm/model";
import { history, undo } from "@tiptap/pm/history";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { describe, expect, it } from "vite-plus/test";

import {
  acceptLiveDoubt,
  applySpokenCorrection,
  beginLiveWords,
  closeLiveWords,
  hearTranscript,
  liveWordsPlugin,
  markLiveDoubts,
  readLiveDoubts,
  readLiveWords,
  removeLiveWords,
  resumeLiveWords,
} from "./liveWords";
import { wordChanges } from "./wordChanges";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*", toDOM: () => ["p", 0] },
    text: {},
  },
});

function draft(text = "", caret = text.length) {
  const paragraph = schema.node("paragraph", null, text ? [schema.text(text)] : []);
  let state = EditorState.create({
    doc: schema.node("doc", null, [paragraph]),
    plugins: [history(), liveWordsPlugin()],
  });
  const apply = (tr: Transaction | null) => {
    if (tr) state = state.apply(tr);
  };
  apply(state.tr.setSelection(TextSelection.create(state.doc, caret + 1)));
  apply(beginLiveWords(state, "a", caret + 1));
  return {
    apply,
    get state() {
      return state;
    },
    /** The draft without the spaces that mark the place's edges. */
    get text() {
      return state.doc.textContent.replace(/ +/g, " ").trim();
    },
    get raw() {
      return state.doc.textContent;
    },
    type(text: string) {
      apply(state.tr.insertText(text));
    },
    close: () => apply(closeLiveWords(state, "a")),
    get caret() {
      return state.selection.from - 1;
    },
    hear: (confirmed: string, provisional = "") =>
      apply(hearTranscript(state, "a", { confirmed, provisional })),
    replace(from: string, to: string) {
      const at = state.doc.textContent.indexOf(from) + 1;
      apply(state.tr.insertText(to, at, at + from.length));
    },
    moveTo: (offset: number) =>
      apply(state.tr.setSelection(TextSelection.create(state.doc, offset + 1))),
  };
}

describe("wordChanges", () => {
  it("aligns on the words both texts share", () => {
    expect(wordChanges(["a", "b", "c", "d"], ["a", "x", "c", "d", "e"])).toEqual([
      { oldFrom: 1, oldTo: 2, newFrom: 1, newTo: 2 },
      { oldFrom: 4, oldTo: 4, newFrom: 4, newTo: 5 },
    ]);
  });
});

describe("live words in a draft", () => {
  it("arrive as text and leave the caret where it was", () => {
    const d = draft("Hola.");
    d.hear("", "el di");
    d.hear("", "el diploy queda");
    expect(d.text).toBe("Hola. el diploy queda");
    expect(d.caret).toBe("Hola.".length);
  });

  it("keep out what the user writes before them", () => {
    const d = draft();
    d.hear("", "el deploy");
    d.type("Equipo: ");
    d.hear("", "el deploy queda");
    d.type("ojo,");
    d.hear("El deploy queda listo.");
    d.close();
    expect(d.raw).toBe("Equipo: ojo, El deploy queda listo.");
  });

  it("keep out what the user writes after them, which stays last", () => {
    const d = draft();
    d.hear("", "el deploy");
    d.moveTo(d.raw.length);
    d.type("gracias");
    d.hear("", "el deploy queda");
    d.type(" a todos");
    d.hear("El deploy queda listo.");
    d.close();
    expect(d.raw).toBe("El deploy queda listo. gracias a todos");
  });

  it("stay on their line when the user goes on in a new one", () => {
    const d = draft();
    d.hear("", "el deploy");
    d.moveTo(d.raw.length);
    d.apply(d.state.tr.split(d.state.selection.from));
    d.type("Abajo");
    d.hear("El deploy queda.");
    d.close();
    expect(d.state.doc.child(0).textContent).toBe("El deploy queda.");
    expect(d.state.doc.child(1).textContent).toBe("Abajo");
  });

  it("put the caret after them when the user never moved", () => {
    const d = draft("Hola.");
    d.hear("El deploy queda.");
    d.close();
    expect(d.raw).toBe("Hola. El deploy queda.");
    expect(d.caret).toBe(d.raw.length);
  });

  it("keep their place when the composer writes the whole draft again", () => {
    const d = draft();
    d.hear("", "el diploy queda");
    d.replace("diploy", "deploy");
    d.moveTo(0);
    const whole = schema.node("paragraph", null, [schema.text("$skill el " + d.raw.trimStart())]);
    d.apply(d.state.tr.replaceWith(0, d.state.doc.content.size, whole));
    d.hear("", "el diploy queda para el jueves");
    expect(d.text).toBe("$skill el el deploy queda para el jueves");
  });

  it("keep the space on both sides in the middle of a draft", () => {
    const d = draft("antes después", 5);
    d.hear("", "uno");
    d.hear("uno dos");
    expect(d.text).toBe("antes uno dos después");
  });

  it("never write again a word the user changed, and still finish the others", () => {
    const d = draft();
    d.hear("", "el diploy queda para el juev");
    d.replace("diploy", "deploy");
    d.hear("", "el diploy queda para el jueves");
    d.hear("El diploi queda para el jueves.");
    expect(d.text).toBe("El deploy queda para el jueves.");
  });

  it("keep a word the user made longer", () => {
    const d = draft();
    d.hear("", "las casa rojas");
    d.apply(d.state.tr.insertText("s", 10));
    d.hear("Las casa, rojas.");
    expect(d.text).toBe("Las casas rojas.");
  });

  it("keep words the user deleted out, and put what follows after them", () => {
    const d = draft();
    d.hear("", "bueno eh el jueves");
    d.replace("eh ", "");
    d.hear("Bueno, eh el jueves vemos.");
    expect(d.text).toBe("Bueno, el jueves vemos.");
  });

  it("keep text the user added between them", () => {
    const d = draft();
    d.hear("", "el deploy queda");
    d.replace("deploy", "deploy (de la web)");
    d.hear("El deploy queda listo.");
    expect(d.text).toBe("El deploy (de la web) queda listo.");
  });

  it("leave a caret that moved away where it is", () => {
    const d = draft();
    d.hear("", "uno dos tres");
    d.moveTo(6);
    d.hear("", "uno dos tres cuatro");
    expect(d.caret).toBe(6);
    expect(d.text).toBe("uno dos tres cuatro");
  });

  it("are not undone with the user's edit", () => {
    const d = draft();
    d.hear("", "el diploy queda");
    d.replace("diploy", "deploy");
    d.hear("", "el diploy queda para el jueves");
    undo(d.state, d.apply);
    expect(d.text).toBe("el diploy queda para el jueves");
  });

  it("leave with their recording", () => {
    const d = draft("Hola.");
    d.hear("", "uno dos");
    d.apply(removeLiveWords(d.state, "a"));
    expect(d.text).toBe("Hola.");
  });

  it("take a spoken correction, and the final text does not bring it back", () => {
    const d = draft();
    d.hear("", "el diploy queda para el jueves perdón quise decir deploy");
    d.apply(
      applySpokenCorrection(d.state, "a", {
        wrong: "diploy",
        right: "deploy",
        spoken: "perdón quise decir deploy",
      }),
    );
    expect(d.text).toBe("el deploy queda para el jueves");
    d.hear("El diploy queda para el jueves, perdón, quise decir deploy. Avisá.");
    expect(d.text).toBe("El deploy queda para el jueves, Avisá.");
  });

  it("take a spoken correction heard in parts, or answered without its punctuation", () => {
    const said = "Nos juntamos el martes a las diez. Perdón, Quise decir el jueves, no el martes.";
    for (const spoken of [
      "Perdón, Quise decir el jueves no el martes",
      "Quise decir el jueves, no el martes",
    ]) {
      const d = draft();
      d.hear(said);
      d.apply(applySpokenCorrection(d.state, "a", { wrong: "martes", right: "jueves", spoken }));
      expect(d.text).toBe("Nos juntamos el jueves a las diez.");
      d.hear(`${said} Llevá los contratos.`);
      expect(d.text).toBe("Nos juntamos el jueves a las diez. Llevá los contratos.");
    }
  });

  it("put an undone spoken correction back where it was said", () => {
    for (const [said, wrong, before] of [
      [
        "Nos vemos el martes a las diez. Perdón, el jueves.",
        "martes",
        "Nos vemos el jueves a las diez.",
      ],
      ["Nos vemos el martes, perdón, el jueves", "martes", "Nos vemos el jueves"],
    ] as const) {
      const d = draft();
      d.hear(said);
      const correction = { wrong, right: "jueves", spoken: "el jueves" };
      d.apply(applySpokenCorrection(d.state, "a", correction));
      expect(d.text).toBe(before);
      d.hear(`${said} Llevá los contratos.`);
      expect(d.text).toBe(`${before} Llevá los contratos.`);
      undo(d.state, d.apply);
      expect(d.text).toBe(`${said} Llevá los contratos.`);
    }
  });

  it("remember a deleted word while a transcript leaves it out", () => {
    const d = draft();
    d.hear("", "uno eh");
    d.replace(" eh", "");
    d.hear("", "uno");
    d.hear("", "uno eh dos");
    expect(d.text).toBe("uno dos");
    d.replace("dos", "2");
    d.hear("", "uno eh");
    d.hear("Uno eh dos tres.");
    expect(d.text).toBe("Uno 2 tres.");
  });

  it("know a deleted word again with other capitals and punctuation", () => {
    const d = draft();
    d.hear("", "uno eh");
    d.replace(" eh", "");
    d.hear("", "uno");
    d.hear("Uno, Eh, dos.");
    expect(d.text).toBe("Uno, dos.");
  });

  it("write a new word heard where the user deleted another", () => {
    const d = draft();
    d.hear("", "uno eh");
    d.replace(" eh", "");
    d.hear("uno martes");
    expect(d.text).toBe("uno martes");
  });

  it("never go inside a word when the draft lost their last one", () => {
    const d = draft();
    d.hear("", "Nimbus está");
    const whole = schema.node("paragraph", null, [schema.text("Nimbus")]);
    d.apply(d.state.tr.replaceWith(0, d.state.doc.content.size, whole));
    d.hear("", "Nimbus está listo");
    expect(d.text).toBe("Nimbus listo");
  });

  it("of two recordings that meet stay in order", () => {
    const d = draft();
    d.hear("", "uno dos");
    d.apply(beginLiveWords(d.state, "b", readLiveWords(d.state, "a")!.end));
    d.apply(hearTranscript(d.state, "b", { confirmed: "", provisional: "cuatro" }));
    d.hear("uno dos tres");
    d.apply(hearTranscript(d.state, "b", { confirmed: "cuatro cinco", provisional: "" }));
    expect(d.text).toBe("uno dos tres cuatro cinco");
  });

  it("stay on their empty line in a rebuilt document", () => {
    const d = draft();
    const lines = (...texts: string[]) =>
      texts.map((text) => schema.node("paragraph", null, text ? [schema.text(text)] : []));
    const rewrite = (...texts: string[]) =>
      d.apply(d.state.tr.replaceWith(0, d.state.doc.content.size, lines(...texts)));
    rewrite("antes", "", "después");
    d.apply(beginLiveWords(d.state, "a", 8));
    rewrite("Intro antes", "", "después");
    d.hear("", "uno");
    expect(d.state.doc.child(1).textContent.trim()).toBe("uno");
  });

  it("leave without what the user wrote between them", () => {
    const d = draft("Notas:");
    d.hear("", "uno diploy dos");
    d.replace("diploy", "deploy");
    d.moveTo(d.raw.indexOf("deploy"));
    d.type("mi nota ");
    d.apply(removeLiveWords(d.state, "a"));
    expect(d.text).toBe("Notas: mi nota");
  });

  it("leave with what the user wrote in place of one, by Vim's c or by hand", () => {
    const d = draft("Notas:");
    d.hear("", "uno diploy dos");
    d.replace("diploy", "");
    d.moveTo(d.raw.indexOf("uno") + 4);
    for (const letter of "deploy") d.type(letter);
    expect(d.text).toBe("Notas: uno deploy dos");
    d.hear("Uno diploi dos.");
    expect(d.text).toBe("Notas: Uno deploy dos.");
    d.apply(removeLiveWords(d.state, "a"));
    expect(d.text).toBe("Notas:");
  });

  it("leave the end of a word the user goes on with after deleting the next", () => {
    const d = draft();
    d.hear("", "uno dos");
    d.moveTo(d.raw.indexOf("dos"));
    d.type("mi nota ");
    d.replace(" dos", "");
    d.moveTo(d.raw.indexOf("nota") + 4);
    d.type("s");
    d.apply(removeLiveWords(d.state, "a"));
    expect(d.text).toBe("mi notas");
  });

  it("leave a word of the user's beside one they deleted", () => {
    const d = draft();
    d.hear("", "uno dos");
    d.moveTo(d.raw.indexOf("dos"));
    d.type("mi nota ");
    d.replace(" dos", "");
    d.apply(removeLiveWords(d.state, "a"));
    expect(d.text).toBe("mi nota");
  });

  it("refuse a spoken correction of what the user already changed", () => {
    const d = draft();
    d.hear("Nos vemos el martes o el martes. Perdón, quise decir el jueves.");
    d.apply(d.state.tr.insertText("lunes", 26, 32));
    const text = d.text;
    for (const wrong of ["martes", "lunes"]) {
      d.apply(
        applySpokenCorrection(d.state, "a", {
          wrong,
          right: "jueves",
          spoken: "Perdón, quise decir el jueves",
        }),
      );
      expect(d.text).toBe(text);
    }
  });

  it("refuse a spoken correction inside what the user wrote over a word", () => {
    const d = draft();
    d.hear("Nos vemos el martes. Perdón, quise decir el jueves.");
    d.replace("martes", "lunes, no martes");
    const spoken = "Perdón, quise decir el jueves";
    d.apply(applySpokenCorrection(d.state, "a", { wrong: "martes", right: "jueves", spoken }));
    expect(d.text).toContain("el lunes, no martes. Perdón");
  });

  it("refuse a correction that would take part of the message with it", () => {
    for (const [said, spoken] of [
      [
        "El martes. Perdón, quise decir el jueves. Luego llamá.",
        "Perdón, quise decir el jueves. Luego llamá",
      ],
      ["El martes. El jueves.", "El jueves"],
      [
        "El martes. Perdón, quise decir el jueves. No te olvides del informe.",
        "Perdón, quise decir el jueves. No te olvides del informe",
      ],
      [
        "El martes. Perdón, quise decir el jueves. No te olvides de avisar si el martes no podés.",
        "Perdón, quise decir el jueves. No te olvides de avisar si el martes no podés",
      ],
    ] as const) {
      const d = draft();
      d.hear(said);
      d.apply(applySpokenCorrection(d.state, "a", { wrong: "martes", right: "jueves", spoken }));
      expect(d.text).toBe(said);
    }
  });

  it("keep an apology that belongs to the message", () => {
    const d = draft();
    d.hear("Le pedí perdón. Quise decir pedimos.");
    d.apply(
      applySpokenCorrection(d.state, "a", {
        wrong: "pedí",
        right: "pedimos",
        spoken: "Quise decir pedimos",
      }),
    );
    expect(d.text).toBe("Le pedimos perdón.");
  });

  it("take a second correction of the same word", () => {
    const d = draft();
    const first = "Nos vemos el martes. Perdón, quise decir el jueves.";
    d.hear(first);
    const correct = (wrong: string, right: string) =>
      d.apply(
        applySpokenCorrection(d.state, "a", { wrong, right, spoken: `quise decir el ${right}` }),
      );
    correct("martes", "jueves");
    d.hear(`${first} Perdón, quise decir el viernes.`);
    correct("jueves", "viernes");
    expect(d.text).toBe("Nos vemos el viernes.");
  });

  it("find their place again in a rebuilt document", () => {
    const d = draft();
    d.hear("uno diploy tres");
    d.replace("diploy", "deploy");
    const parked = { region: readLiveWords(d.state, "a")!, doc: d.state.doc };
    const other = draft("uno deploy tres y algo");
    other.apply(resumeLiveWords(other.state, "a", parked));
    other.hear("Uno diploy tres cuatro");
    expect(other.text).toBe("Uno deploy tres cuatro y algo");
  });
});

describe("doubted words", () => {
  const doubted = () => {
    const d = draft();
    d.hear("", "el diploy queda y el merch espera");
    d.apply(
      markLiveDoubts(d.state, "a", 0, 7, [
        { word: "diploy", likely: "deploy" },
        { word: "merch", likely: "merge" },
      ]),
    );
    return d;
  };
  const words = (d: ReturnType<typeof draft>) => readLiveDoubts(d.state).map(({ word }) => word);

  it("stay marked while more words arrive and punctuation lands", () => {
    const d = doubted();
    d.hear("El diploy queda, y el merch, espera.", "Bueno");
    expect(words(d)).toEqual(["diploy", "merch"]);
  });

  it("are settled by the suggestion, which the final text keeps", () => {
    const d = doubted();
    d.apply(acceptLiveDoubt(d.state, readLiveDoubts(d.state)[0]!));
    expect(words(d)).toEqual(["merch"]);
    d.hear("El diploy queda y el merch espera.");
    expect(d.text).toBe("El deploy queda y el merch espera.");
  });

  it("are settled by any edit of the word, by hand or by a later transcript", () => {
    const d = doubted();
    d.replace("diploy", "despliegue");
    d.hear("", "el diploy queda y el merge espera");
    expect(words(d)).toEqual([]);
  });

  it("never mark a word the user wrote, part of a word, or an accent", () => {
    const d = draft();
    d.hear("", "el diploy y el comité");
    d.replace("diploy", "deploi");
    d.apply(
      markLiveDoubts(d.state, "a", 0, 5, [
        { word: "deploi", likely: "deploy" },
        { word: "comit", likely: "commit" },
        { word: "El", likely: "el" },
      ]),
    );
    expect(words(d)).toEqual([]);
  });

  it("stay on their own word when the composer writes the whole draft again", () => {
    const d = draft("Nimbus ya");
    d.hear("", "Nimbus luego");
    d.apply(markLiveDoubts(d.state, "a", 0, 2, [{ word: "Nimbus", likely: null }]));
    const text = `Revisá ${d.text}`;
    const whole = schema.node("paragraph", null, [schema.text(text)]);
    d.apply(d.state.tr.replaceWith(0, d.state.doc.content.size, whole));
    expect(readLiveDoubts(d.state).map(({ from }) => from - 1)).toEqual([
      text.lastIndexOf("Nimbus"),
    ]);
  });

  it("are not guessed when one of two equal words is gone", () => {
    const d = draft("Nimbus");
    d.hear("", "Nimbus");
    d.apply(markLiveDoubts(d.state, "a", 0, 1, [{ word: "Nimbus", likely: null }]));
    const whole = schema.node("paragraph", null, [schema.text("Revisá Nimbus")]);
    d.apply(d.state.tr.replaceWith(0, d.state.doc.content.size, whole));
    expect(readLiveDoubts(d.state)).toEqual([]);
  });

  it("mark a name everywhere, until the user says it is right", () => {
    const d = draft();
    d.hear("", "Martínez y Nimbus y Martínez");
    const mark = () =>
      d.apply(
        markLiveDoubts(
          d.state,
          "a",
          0,
          9,
          ["Martínez", "Nimbus"].map((word) => ({ word, likely: null })),
        ),
      );
    mark();
    expect(words(d)).toEqual(["Martínez", "Nimbus", "Martínez"]);
    d.apply(acceptLiveDoubt(d.state, readLiveDoubts(d.state)[0]!));
    d.hear("", "Martínez y Nimbus y Martínez otra vez Martínez");
    mark();
    expect(words(d)).toEqual(["Nimbus"]);
    expect(d.text).toBe("Martínez y Nimbus y Martínez otra vez Martínez");
  });
});
