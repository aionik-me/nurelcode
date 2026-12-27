// Text as a filter should read it: compatibility forms folded (NFKC: fullwidth "ｉｇｎｏｒｅ", ligatures),
// accents and invisible format characters dropped, and the Cyrillic and Greek letters that look like
// Latin ones read as those ("Ignоre" with a Cyrillic о is "Ignore"). For matching only: never shown.
const LOOKALIKE = new Map(Object.entries({
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", ѕ: "s", і: "i", ї: "i", ј: "j", һ: "h", ԁ: "d", ԛ: "q", ԝ: "w", ӏ: "l", ɡ: "g",
  А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", Р: "P", С: "C", Т: "T", У: "Y", Х: "X", Ѕ: "S", І: "I", Ј: "J",
  α: "a", β: "b", ε: "e", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ω: "w",
  Α: "A", Β: "B", Ε: "E", Ζ: "Z", Η: "H", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T", Υ: "Y", Χ: "X",
}))

export function foldConfusables(text) {
  return String(text).normalize("NFKD").replace(/[\p{M}\p{Cf}]/gu, "").normalize("NFKC").replace(/[^\x00-\x7F]/g, (character) => LOOKALIKE.get(character) ?? character)
}
