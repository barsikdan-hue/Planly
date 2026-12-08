'use client';
import { useState } from 'react';
import { networkNames, type Media, type Network, type Post } from '@/lib/planner';
import { orderedPostMedia } from '@/lib/post-media';

export function PublicationPreview({ post, media }: { post: Post; media: Media[] }) {
    const [selected, setSelected] = useState<Network>();
    const network = selected && post.networks.includes(selected) ? selected : post.networks[0];
    const text = network ? post.overrides[network] ?? post.text : post.text;
    const attachments = orderedPostMedia(post.mediaIds, media);

    return <section className="publication-preview" aria-label="Предпросмотр публикации">
        <h3>Как будет выглядеть пост</h3>
        {post.networks.length > 0 && <div className="publication-preview-networks" role="group" aria-label="Площадка предпросмотра">
            {post.networks.map(item => <button key={item} type="button" aria-pressed={item === network} onClick={() => setSelected(item)}>
                {networkNames[item]}
            </button>)}
        </div>}
        <div className="publication-preview-card">
            {attachments.length > 0 && <div className="publication-preview-media">
                {attachments.map(asset => asset.type.startsWith('video/')
                    ? <video key={asset.id} src={asset.url} controls playsInline preload="metadata" aria-label={asset.name}/>
                    : <img key={asset.id} src={asset.url} alt={asset.name}/>)}
            </div>}
            {text && <p className="detail-text">{text}</p>}
        </div>
    </section>;
}
