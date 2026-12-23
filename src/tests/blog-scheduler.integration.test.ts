import request from 'supertest';
import { app, loginAsAdmin } from './helpers/http';
import { createTestAuthor, createTestBlog } from './helpers/blog';
import { isMongoTestReady } from './helpers/mongo-gate';
import { Blog } from '@modules/blogs/model/blog.model';
import { blogService } from '@modules/blogs/service/blog.service';
import { revalidateBlogContent } from '@core/revalidation/frontend-revalidation';

jest.mock('@core/revalidation/frontend-revalidation', () => ({
  revalidateBlogContent: jest.fn(),
}));

const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60000);

async function scheduled(title: string, scheduledPublishAt: Date) {
  const agent = await loginAsAdmin();
  const author = await createTestAuthor(agent);
  const blog = await createTestBlog(agent, { title, author: author.id });
  await Blog.updateOne(
    { _id: blog.id },
    { $set: { publicationStatus: 'scheduled', scheduledPublishAt, publishedAt: null } },
  );
  return blog;
}

beforeEach(() => {
  if (!isMongoTestReady()) throw new Error('Blog scheduler tests require in-memory MongoDB.');
  jest.mocked(revalidateBlogContent).mockClear();
});

describe('blog scheduler', () => {
  it('publishes due posts, refreshes the website and leaves future posts alone', async () => {
    const due = await scheduled('Due post', minutesFromNow(-5));
    const later = await scheduled('Later post', minutesFromNow(60));
    expect(await blogService.publishScheduledBlogs()).toBe(1);
    expect((await Blog.findById(due.id))?.publicationStatus).toBe('published');
    expect((await Blog.findById(later.id))?.publicationStatus).toBe('scheduled');
    expect(revalidateBlogContent).toHaveBeenCalledWith(due.slug);
    await request(app).get(`/api/v1/blogs/public/slug/${later.slug}`).expect(404);
  });

  it('still publishes the others when one post cannot be saved', async () => {
    const broken = await scheduled('Broken post', minutesFromNow(-10));
    const good = await scheduled('Good post', minutesFromNow(-5));
    await Blog.collection.updateOne({ slug: broken.slug }, { $unset: { title: '' } });
    expect(await blogService.publishScheduledBlogs()).toBe(1);
    expect((await Blog.findById(good.id))?.publicationStatus).toBe('published');
  });

  it('does not change the last updated date when someone reads a post', async () => {
    const post = await scheduled('Read post', minutesFromNow(-5));
    await blogService.publishScheduledBlogs();
    const before = await Blog.findById(post.id);
    await request(app).get(`/api/v1/blogs/public/slug/${post.slug}`).expect(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = await Blog.findById(post.id);
    expect(after?.viewCount).toBe((before?.viewCount ?? 0) + 1);
    expect(after?.updatedAt).toEqual(before?.updatedAt);
  });
});
