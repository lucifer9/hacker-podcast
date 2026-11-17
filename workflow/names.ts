export const stepNames = {
  topStories(today: string): string {
    return `fetch Hacker News top stories for ${today}`
  },
  storyContent(story: Story): string {
    return `fetch story content ${story.id}`
  },
  storySummary(story: Story): string {
    return `summarize story ${story.id} v2`
  },
  audioSegment(index: number): string {
    return `synthesize audio segment ${index + 1} v2`
  },
  generatePodcastScript: 'generate podcast script',
  generateBlogArticle: 'generate blog article',
  generateIntro: 'generate podcast intro',
  mergeAudioSegments: 'merge audio segments v2',
  saveEpisodeContent: 'save episode content v2',
} as const
