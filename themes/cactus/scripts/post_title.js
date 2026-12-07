hexo.extend.tag.register('post_title', function(args) {
    const slug = args[0];
  
    // 1. If no argument is passed, return the current post's title
    if (!slug) {
      return this.title || '';
    }
  
    // 2. Look up the post by its filename/slug
    const Post = hexo.model('Post');
    const post = Post.findOne({ slug: slug });
  
    return post ? post.title : '';
  });
