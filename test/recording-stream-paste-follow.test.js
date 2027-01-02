'use strict';
// Durable, source-derived association; all values below are invented data in a fresh local database.
const assert = require('node:assert/strict');
const { testDb } = require('./helpers/db');
const rec = require('../server/pastes/recording-pictures');
const stream = id => JSON.stringify({service:'live',type:'stream',id:String(id)});
const at = n => new Date(Date.UTC(2027,0,1,0,0,n)).toISOString();
const ready = (id, streamId, n, visibility='public') => rec.changeOf({source:'media',event_type:'media.vod.ready',
    payload:{id:String(id),stream_id:String(streamId),visibility},timestamp:at(n)});
const change = (id, n, visibility) => rec.changeOf({source:'media',event_type: visibility==='deleted'?'media.object.deleted':'media.object.visibility_changed',
    payload:{kind:'vod',legacy_ref:'legacy:live:vod:'+id,visibility,changed_at:at(n),deleted_at:at(n)},timestamp:at(n)});

(async()=>{
    const db=await testDb();
    try {
        const add=async(slug,ref,metadata=null,origin='ai',visibility='public')=>db.prepare(
            'INSERT INTO pastes (slug,title,content,origin,visibility,stream_ref,metadata) VALUES (?,?,?,?,?,?,?) RETURNING *'
        ).get(slug,'Fixture','Inert text',origin,visibility,ref,metadata);
        const show=async slug=>(await db.prepare('SELECT visibility FROM pastes WHERE slug=?').get(slug)).visibility;
        await add('moment',stream(100));
        await add('other',stream(1001));
        await add('reordered',JSON.stringify({id:'100',type:'stream',service:'live'}));
        await add('person',stream(100),null,'user');
        await add('hand',stream(100),null,'ai','private');
        await add('direct',stream(100),JSON.stringify({vod_id:'12'}));
        // An earlier state is retained if the mapping arrives later, even when ready says public.
        const mapping=ready(11,100,1);
        assert.equal(mapping.streamId,'100','the production ready field establishes the association');
        await rec.apply(db,change(11,3,'private'));
        await rec.apply(db,mapping);
        assert.equal(await show('moment'),'private','known recording audience follows the new mapping');
        assert.equal(await show('reordered'),'private','field order does not change the stream identity');
        assert.equal(await show('other'),'public');
        assert.equal(await show('person'),'public');
        assert.equal(await show('direct'),'public','explicit recording id takes precedence');
        await rec.apply(db,ready(12,100,4));
        assert.equal(await show('moment'),'private','another public part does not widen the first');
        assert.equal(await db.tx(()=>rec.hidden(db,'ai',null,stream(100))),true,'new stream-only row inherits the known restriction');
        assert.equal(await db.tx(()=>rec.hidden(db,'ai',null,stream(1001))),false,'unmapped distinct stream is not guessed');
        const newer=await add('new-moment',stream(100));
        await db.tx(()=>rec.followNew(db,newer));
        assert.equal(await show('new-moment'),'private');
        await rec.apply(db,change(11,5,'public'));
        assert.equal(await show('moment'),'public','all mapped parts public again');
        assert.equal(await show('new-moment'),'public');
        assert.equal(await show('hand'),'private','hand choice never widened');
        await rec.apply(db,ready(13,100,6,'unlisted'));
        assert.equal(await show('moment'),'unlisted','strictest link-only sibling controls the stream');
        await rec.apply(db,change(12,7,'deleted'));
        assert.equal(await show('moment'),'private');
        assert.equal(await show('direct'),'private');
        await rec.apply(db,ready(12,100,8));
        assert.equal(await show('moment'),'private','ready cannot overwrite an established outcome');
        assert.equal(await show('other'),'public');
    }finally{await db.close();}
    console.log('recording stream paste follow: ok');
})().catch(e=>{console.error(e);process.exit(1);});
