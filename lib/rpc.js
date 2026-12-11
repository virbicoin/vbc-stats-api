'use strict';

// The node's JSON-RPC over HTTP, with what the reporter needs: a few calls, block and pending
// transaction filters, and a sync watcher. It takes the place of web3 0.15.3 (2016), which made
// its synchronous requests through a child process, pulled a git dependency, and threw out of
// the process when the node stopped answering (its eth_syncing formatter ran on the missing
// result).
//
// Answers keep the shape web3 0.15.3 gave them, because that is what vbc-stats reads: block
// number, gas, size and timestamp as numbers; difficulty, total difficulty and gas price as
// decimal strings (no digits lost above 2^53).

var http = require('http');

// web3 0.15.3 polled filters and eth_syncing every 500 ms. Here the next poll starts 500 ms
// after the last one ended, so polls do not pile up on a slow node.
var POLL_INTERVAL = 500;
var REQUEST_TIMEOUT = 30000;

// A hex or a decimal integer, as web3 0.15.3's toDecimal took them: answers are hex, except that
// Ovbc answers eth_protocolVersion in decimal ("65").
var INTEGER = /^(0x[0-9a-f]+|[0-9]+)$/i;

// '0x1a' or '26' -> 26. Anything else (null, a missing field) stays as it is.
function toNumber (value)
{
	return typeof value === 'string' && INTEGER.test(value) ? Number(BigInt(value)) : value;
}

// '0x5c0000000' -> '24696061952'
function toDecimal (value)
{
	return typeof value === 'string' && INTEGER.test(value) ? BigInt(value).toString(10) : value;
}

function formatBlock (block)
{
	if (block && typeof block === 'object')
	{
		block.number = toNumber(block.number);
		block.gasLimit = toNumber(block.gasLimit);
		block.gasUsed = toNumber(block.gasUsed);
		block.size = toNumber(block.size);
		block.timestamp = toNumber(block.timestamp);
		block.difficulty = toDecimal(block.difficulty);
		block.totalDifficulty = toDecimal(block.totalDifficulty);
	}

	return block;
}

function formatSyncing (sync)
{
	if (sync && typeof sync === 'object')
	{
		sync.startingBlock = toNumber(sync.startingBlock);
		sync.currentBlock = toNumber(sync.currentBlock);
		sync.highestBlock = toNumber(sync.highestBlock);
	}

	return sync;
}

function Rpc (url)
{
	this.url = url;
	this.lastId = 0;
	this.watchers = [];
}

// callback(error, result). An error the node answered with has `answered` set (and the
// JSON-RPC `code`); any other error means there was no answer (refused, dropped, timed out, not
// JSON). Node's own network errors carry a `code` too ('ECONNRESET'), so that is not the test.
Rpc.prototype.call = function (method, params, callback)
{
	var body = JSON.stringify({ jsonrpc: '2.0', id: ++this.lastId, method: method, params: params || [] });
	var done = false;

	function finish (error, result)
	{
		if (done)
			return;

		done = true;
		callback(error, result);
	}

	// A connection per request, as web3 0.15.3 had (its xmlhttprequest used agent: false). With
	// keep-alive, a request that meets the node closing an idle connection fails with ECONNRESET,
	// and one failed stats update reports the node inactive. These are a few small requests a
	// second to the node on the same host.
	var request = http.request(this.url, {
		method: 'POST',
		agent: false,
		headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
	}, function (response)
	{
		var chunks = [];

		response.on('data', function (chunk) { chunks.push(chunk); });
		response.on('error', finish);
		response.on('end', function ()
		{
			var reply;

			try {
				reply = JSON.parse(Buffer.concat(chunks).toString());
			}
			catch (err) {
				return finish(new Error(method + ': the node answered HTTP ' + response.statusCode + ' without JSON'));
			}

			if (reply === null || typeof reply !== 'object')
				return finish(new Error(method + ': the node answered without a result'));

			if (reply.error)
			{
				var error = new Error(method + ': ' + (reply.error.message || JSON.stringify(reply.error)));
				error.answered = true;
				error.code = reply.error.code;

				return finish(error);
			}

			if (!Object.prototype.hasOwnProperty.call(reply, 'result'))
				return finish(new Error(method + ': the node answered without a result'));

			finish(null, reply.result);
		});
	});

	request.setTimeout(REQUEST_TIMEOUT, function ()
	{
		request.destroy(new Error(method + ': no answer in ' + REQUEST_TIMEOUT / 1000 + ' s'));
	});
	request.on('error', finish);
	request.end(body);
};

function formatted (format, callback)
{
	return function (error, result)
	{
		callback(error, error ? result : format(result));
	};
}

// Like web3 0.15.3's isConnected(): any JSON-RPC answer counts, an error answer too.
Rpc.prototype.isConnected = function (callback)
{
	this.call('net_listening', [], function (error)
	{
		callback(!error || error.answered === true);
	});
};

// A block by hash, else by number or 'latest' / 'pending' (web3 0.15.3 chose the same way),
// with transaction hashes only.
Rpc.prototype.getBlock = function (block, callback)
{
	var byHash = typeof block === 'string' && block.indexOf('0x') === 0;

	this.call(byHash ? 'eth_getBlockByHash' : 'eth_getBlockByNumber',
		[typeof block === 'number' ? '0x' + block.toString(16) : block, false],
		formatted(formatBlock, callback));
};

Rpc.prototype.getPeerCount = function (callback)
{
	this.call('net_peerCount', [], formatted(toNumber, callback));
};

Rpc.prototype.getMining = function (callback)
{
	this.call('eth_mining', [], callback);
};

Rpc.prototype.getHashrate = function (callback)
{
	this.call('eth_hashrate', [], formatted(toNumber, callback));
};

Rpc.prototype.getGasPrice = function (callback)
{
	this.call('eth_gasPrice', [], formatted(toDecimal, callback));
};

Rpc.prototype.getSyncing = function (callback)
{
	this.call('eth_syncing', [], formatted(formatSyncing, callback));
};

Rpc.prototype.getProtocolVersion = function (callback)
{
	this.call('eth_protocolVersion', [], formatted(toNumber, callback));
};

Rpc.prototype.getPendingTransactionCount = function (callback)
{
	this.call('eth_getBlockTransactionCountByNumber', ['pending'], formatted(toNumber, callback));
};

function remove (list, item)
{
	var i = list.indexOf(item);

	if (i !== -1)
		list.splice(i, 1);
}

// Calls `method` every POLL_INTERVAL ms until stop(). Answers go to onAnswer, error answers to
// onError. No answer at all is passed over, as web3 0.15.3 did: the 5-second stats update finds
// the node gone and reconnects.
function poll (rpc, method, params, onAnswer, onError)
{
	var poller = { stopped: false, timer: null };

	function next ()
	{
		poller.timer = setTimeout(function ()
		{
			poller.timer = null;

			rpc.call(method, params, function (error, result)
			{
				if (poller.stopped)
					return;

				if (!error)
					onAnswer(result);
				else if (error.answered)
					onError(error);

				if (!poller.stopped)
					next();
			});
		}, POLL_INTERVAL);
	}

	poller.stop = function ()
	{
		poller.stopped = true;

		if (poller.timer)
			clearTimeout(poller.timer);
	};

	next();

	return poller;
}

// A block filter ('latest') or a pending transaction filter ('pending') on the node, like
// web3 0.15.3's eth.filter(): watch(callback) gets callback(null, hash) for each new block or
// transaction, and callback(error) when the node refuses the filter (a restarted node has
// forgotten it). stopWatching() stops the polls and removes the filter from the node.
Rpc.prototype.filter = function (type)
{
	var self = this;
	var filter = { id: null, poller: null, stopped: false };

	filter.watch = function (callback)
	{
		// listed from now on, so that reset() also stops a filter the node has not created yet
		self.watchers.push(filter);

		self.call(type === 'pending' ? 'eth_newPendingTransactionFilter' : 'eth_newBlockFilter', [], function (error, id)
		{
			if (filter.stopped)
			{
				if (!error)
					self.call('eth_uninstallFilter', [id], function () {});

				return;
			}

			if (error)
				return callback(error);

			filter.id = id;
			filter.poller = poll(self, 'eth_getFilterChanges', [id], function (changes)
			{
				if (!Array.isArray(changes))
					return;

				changes.forEach(function (change)
				{
					if (!filter.stopped)
						callback(null, change);
				});
			}, callback);
		});

		return filter;
	};

	filter.stopWatching = filter.stop = function ()
	{
		if (filter.stopped)
			return;

		filter.stopped = true;
		remove(self.watchers, filter);

		if (filter.poller)
			filter.poller.stop();

		if (filter.id !== null)
			self.call('eth_uninstallFilter', [filter.id], function () {});
	};

	return filter;
};

// Watches eth_syncing like web3 0.15.3's eth.isSyncing(callback): when syncing starts the
// callback gets `true` first and then the sync object; while it syncs, the object after every
// poll; when it stops, `false`. callback(error) on an error answer.
Rpc.prototype.isSyncing = function (callback)
{
	var self = this;
	var last = false;
	var watcher = { isSync: true, stopped: false };

	var poller = poll(this, 'eth_syncing', [], function (sync)
	{
		sync = formatSyncing(sync);

		if (sync === last)
			return;

		if (!last && sync && typeof sync === 'object')
			callback(null, true);

		// on the next turn, so that what the caller does for `true` comes first
		setTimeout(function ()
		{
			if (!watcher.stopped)
				callback(null, sync);
		}, 0);

		last = sync;
	}, callback);

	watcher.stopWatching = watcher.stop = function ()
	{
		if (watcher.stopped)
			return;

		watcher.stopped = true;
		remove(self.watchers, watcher);
		poller.stop();
	};

	this.watchers.push(watcher);

	return watcher;
};

// Stops every filter, and the sync watchers too unless keepSyncing (web3 0.15.3's reset()).
Rpc.prototype.reset = function (keepSyncing)
{
	this.watchers.slice().forEach(function (watcher)
	{
		if (!keepSyncing || !watcher.isSync)
			watcher.stop();
	});
};

module.exports = Rpc;
