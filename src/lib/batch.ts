import type { Episode, Job, Note } from "./types";

export function missingEpisodes(course: Episode, notes: Note[], jobs: Job[]) {
  const noted = new Set(
    notes
      .filter((note) => !note.deleted && note.state === "done" && note.markdown.trim().length > 0)
      .map((note) => note.episodeId),
  );
  const active = new Set(
    jobs
      .filter((job) => job.kind === "note" && ["queued", "running"].includes(job.state))
      .map((job) => job.episodeId),
  );
  return course.pages.filter((page) => {
    const id = `${course.bvid}:${page.cid}`;
    return !noted.has(id) && !active.has(id);
  }).map((page) => ({
    ...course,
    id: `${course.bvid}:${page.cid}`,
    cid: page.cid,
    page: page.page,
    title: course.pages.length > 1 ? page.title : course.courseTitle,
    duration: page.duration || course.duration,
    url: `https://www.bilibili.com/video/${course.bvid}/?p=${page.page}`,
  }));
}
