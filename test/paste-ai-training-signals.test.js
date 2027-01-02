'use strict';
// The paste's three actual read surfaces use its owner's current preference.
// The reader returns only invented local preference data; no external service.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/app');
const tags = r => (r.headers.get('x-robots-tag') || '').split(',').map(x=>x.trim()).filter(Boolean);
const robots = r => ((/<meta name="robots" content="([^"]*)">/.exec(r.text)||[])[1] || '').split(',').map(x=>x.trim());
const hasNo = xs => xs.includes('noai') && xs.includes('noimageai');

(async()=>{
    let allowed = false;
    const asked = [];
    const reader = {
        filter: async ids => { asked.push([...ids]); return allowed ? ids : []; },
        known: () => ({useForTraining:allowed}),
    };
    const t = await boot({pasteLimits:{cooldownSeconds:0},appOpts:{aiTraining:reader,startSharingWorker:false}});
    const person=t.network.addUser({network_user_id:71,username:'fixtureowner',display_name:'fixtureowner'});
    const jwt=t.network.sign({id:person.network_user_id,subject_id:person.subject_id,username:person.username,display_name:person.username,role:'user'});
    const cookies= ['ov_token='+jwt];
    const create=async visibility=>{
        const r=await t.get('/api/pastes',{method:'POST',cookies,headers:{'content-type':'application/json'},body:JSON.stringify({title:'A local note '+visibility,content:'Fixture text only: '+visibility,visibility})});
        assert.equal(r.status,201,r.text);
        return r.json().paste.canonical_slug;
    };
    const read=async (slug,indexed)=>{
        const asOwner = indexed ? {} : {cookies};
        return Promise.all([t.get('/p/'+slug,asOwner),t.get('/p/'+slug+'/raw',asOwner),t.get('/api/pastes/'+slug+'?no_view=1',asOwner)]);
    };
    try {
        const publicSlug=await create('public');
        const linkSlug=await create('unlisted');
        await check('paste owner preference: HTML, raw and API signal no without changing indexing or a body',async()=>{
            for(const [slug,indexed,visibility] of [[publicSlug,true,'public'],[linkSlug,false,'unlisted']]) {
                allowed=false;
                const rs=await read(slug,indexed);
                for(const r of rs) {assert.equal(r.status,200);assert.ok(hasNo(tags(r)),'each successful read has noai and noimageai'); assert.equal(tags(r).filter(x=>x==='noai').length,1); assert.equal(tags(r).filter(x=>x==='noimageai').length,1);}
                assert.ok(hasNo(robots(rs[0])),'page robots meta also says no');
                assert.equal(robots(rs[0]).includes('noindex'),!indexed,'keep index policy: '+JSON.stringify({indexed,robots:robots(rs[0])}));
                assert.equal(tags(rs[0]).includes('noindex'),!indexed,'keep existing robots header');
                assert.equal(rs[1].text,'Fixture text only: '+visibility);
                assert.equal(rs[2].json().paste.content,'Fixture text only: '+visibility);
                allowed=true;
                const yes=await read(slug,indexed);
                for(const r of yes) {assert.equal(r.status,200);assert.ok(!tags(r).includes('noai')&&!tags(r).includes('noimageai'),'yes leaves both training directives absent');}
                assert.ok(!hasNo(robots(yes[0])));
                assert.equal(robots(yes[0]).includes('noindex'),!indexed);
                assert.equal(tags(yes[0]).includes('noindex'),!indexed);
            }
            assert.equal(asked.length,12);
            assert.ok(asked.every(ids=>ids.length===1&&ids[0]===person.subject_id),'all reads ask about the stored owner only');
        });
    }finally{await t.close();}
    done();
})().catch(e=>{console.error(e);process.exit(1);});
