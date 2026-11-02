await assert.rejects(admit('one',build),{code:'BUILD_IN_PROGRESS'});
await assert.rejects(admit('failed',async()=>{throw Error('provider failed')}));assert.equal(values.has('deploy:manual-build:failed'),false);
