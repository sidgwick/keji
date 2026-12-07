import type { Episode, Job, Note, NoteKind } from "./types";

export const episodeOfPage = (course: Episode, p: Episode["pages"][number]): Episode => ({
  ...course,
  id: `${course.bvid}:${p.cid}`,
  cid: p.cid,
  page: p.page,
  title: course.pages.length > 1 ? p.title : course.courseTitle,
  duration: p.duration || course.duration,
  url: `https://www.bilibili.com/video/${course.bvid}/?p=${p.page}`,
});

export function missingEpisodes(course: Episode, notes: Note[], jobs: Job[], kind?: NoteKind) {
  const noted = new Set(
    notes
      .filter(
        (n) =>
          !n.deleted &&
          n.state === "done" &&
          n.markdown.trim().length > 0 &&
          (!kind || n.kind === kind),
      )
      .map((n) => n.episodeId),
  );
  const noteKinds = new Map(notes.map((n) => [n.id, n.kind]));
  const active = new Set(
    jobs
      .filter((j) => {
        if (j.kind !== "note" || !["queued", "running"].includes(j.state)) return false;
        const k = j.noteId ? noteKinds.get(j.noteId) : undefined;
        return !kind || !j.noteId || !k || k === kind;
      })
      .map((j) => j.episodeId),
  );
  return course.pages
    .filter((p) => !noted.has(`${course.bvid}:${p.cid}`) && !active.has(`${course.bvid}:${p.cid}`))
    .map((p) => episodeOfPage(course, p));
}
