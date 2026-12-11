'use strict';

require('./utils/logger.js');

var os = require('os');
var Rpc = require('./rpc.js');
var rpc;
var async = require('async');
var _ = require('lodash');
var debounce = require('debounce');
var pjson = require('./../package.json');
var chalk = require('chalk');

var Primus = require('primus'),
	Emitter = require('primus-emit'),
	Latency = require('primus-spark-latency'),
	Socket, socket;

var ETH_VERSION,
	NET_VERSION,
	PROTOCOL_VERSION,
	API_VERSION,
	COINBASE;

var INSTANCE_NAME = process.env.INSTANCE_NAME;
var WS_SECRET = process.env.WS_SECRET || "eth-net-stats-has-a-secret";

var PENDING_WORKS = true;
var MAX_BLOCKS_HISTORY = 40;
var UPDATE_INTERVAL = 5000;
var PING_INTERVAL = 3000;
var MINERS_LIMIT = 5;
var MAX_HISTORY_UPDATE = 50;
var MAX_CONNECTION_ATTEMPTS = 50;
var CONNECTION_ATTEMPTS_TIMEOUT = 1000;
var SOCKET_REOPEN_DELAY = 60000;

Socket = Primus.createSocket({
	transformer: 'websockets',
	pathname: '/api',
	plugin: {emitter: Emitter, sparkLatency: Latency}
});

if(process.env.NODE_ENV === 'production' && INSTANCE_NAME === "")
{
	console.error("No instance name specified!");
	process.exit(1);
}

console.info('   ');
console.info('   ', 'NET STATS CLIENT');
console.success('   ', 'v' + pjson.version);
console.info('   ');
console.info('   ');

function Node ()
{
	this.info = {
		name: INSTANCE_NAME || (process.env.EC2_INSTANCE_ID || os.hostname()),
		contact: (process.env.CONTACT_DETAILS || ""),
		coinbase: null,
		node: null,
		net: null,
		protocol: null,
		api: null,
		port: (process.env.LISTENING_PORT || 30303),
		os: os.platform(),
		os_v: os.release(),
		client: pjson.version,
		canUpdateHistory: true,
	};

	this.id = _.camelCase(this.info.name);

	this.stats = {
		active: false,
		mining: false,
		hashrate: 0,
		peers: 0,
		pending: 0,
		gasPrice: 0,
		block: {
			number: 0,
			hash: '?',
			difficulty: 0,
			totalDifficulty: 0,
			transactions: [],
			uncles: []
		},
		syncing: false,
		uptime: 0
	};

	this._lastBlock = 0;
	this._lastStats = JSON.stringify(this.stats);
	this._lastFetch = 0;
	this._lastPending = 0;

	this._tries = 0;
	this._down = 0;
	this._lastSent = 0;
	this._latency = 0;

	this._rpc = false;
	this._socket = false;

	this._latestQueue = null;
	this.pendingFilter = false;
	this.chainFilter = false;
	this.syncWatch = false;
	this.updateInterval = false;
	this.pingInterval = false;
	this.connectionInterval = false;
	this._reopenTimer = null;
	this._stopped = false;

	this._lastBlockSentAt = 0;
	this._lastChainLog = 0;
	this._lastPendingLog = 0;
	this._chainDebouncer = 0;
	this._chan_min_time = 50;
	this._max_chain_debouncer = 20;
	this._chain_debouncer_cnt = 0;
	this._connection_attempts = 0;
	this._connectionTimer = null;
	this._connectionCheck = 0;
	this._timeOffset = null;

	this.startRpcConnection();

	return this;
}

Node.prototype.startRpcConnection = function()
{
	console.info('Starting RPC connection');

	rpc = new Rpc('http://' + (process.env.RPC_HOST || 'localhost') + ':' + (process.env.RPC_PORT || '8545'));

	this.checkRpcConnection();
}

Node.prototype.checkRpcConnection = function()
{
	var self = this;

	if (this._rpc)
		return;

	// reconnectRpc() can start a new check while an older one waits for its answer: only the
	// newest goes on, so that init() runs once per connection
	var check = ++this._connectionCheck;

	rpc.isConnected(function (connected)
	{
		if (self._rpc || self._stopped || check !== self._connectionCheck)
			return;

		if (connected)
		{
			console.success('RPC connection established');

			self._rpc = true;
			self.init();

			return;
		}

		if (self._connection_attempts < MAX_CONNECTION_ATTEMPTS)
		{
			var delay = CONNECTION_ATTEMPTS_TIMEOUT * ++self._connection_attempts;

			console.error('RPC connection attempt', chalk.cyan('#' + self._connection_attempts), 'failed');
			console.error('Trying again in', chalk.cyan(delay + ' ms'));

			self._connectionTimer = setTimeout(function ()
			{
				self._connectionTimer = null;
				self.checkRpcConnection();
			}, delay);
		}
		else
		{
			// About 21 minutes without the node. Exit, and let the supervisor (systemd, pm2 or
			// Docker) start the reporter again; it then waits for the node from the beginning.
			console.error('RPC connection failed', chalk.cyan(MAX_CONNECTION_ATTEMPTS), 'times. Exiting');

			process.exit(1);
		}
	});
}

Node.prototype.reconnectRpc = function()
{
	console.warn("Uninstalling filters and update interval");

	this._rpc = false;
	this._connection_attempts = 0;

	if(this.updateInterval)
		clearInterval(this.updateInterval);

	if(this._connectionTimer)
	{
		clearTimeout(this._connectionTimer);
		this._connectionTimer = null;
	}

	// the filters only: the sync watcher stays until setWatches() replaces it
	rpc.reset(true);

	console.info("RPC reconnect attempts started");

	this.checkRpcConnection();
}

Node.prototype.startSocketConnection = function()
{
	// Once only: init() comes back here after every RPC reconnect, and the socket looks
	// after its own reconnects (see reopenSocket).
	if( !socket )
	{
		console.info('wsc', 'Starting socket connection');

		socket = new Socket( process.env.WS_SERVER || 'ws://localhost:3000' );

		this.setupSockets();
	}
}

Node.prototype.setupSockets = function()
{
	var self = this;

	// Setup events
	socket.on('open', function open()
	{
		console.info('wsc', 'The socket connection has been opened.');
		console.info('   ', 'Trying to login');

		socket.emit('hello', {
			id: self.id,
			info: self.info,
			secret: WS_SECRET
		});
	})
	.on('ready', function()
	{
		self._socket = true;
		console.success('wsc', 'The socket connection has been established.');

		self.getLatestBlock();
		self.getPending();
		self.getStats(true);
	})
	.on('data', function incoming(data)
	{
		console.stats('Socket received some data', data);
	})
	.on('history', function (data)
	{
		console.stats('his', 'Got history request');

		self.getHistory( data );
	})
	.on('node-pong', function(data)
	{
		var now = _.now();
		var latency = Math.ceil( (now - data.clientTime) / 2 );

		socket.emit('latency', {
			id: self.id,
			latency: latency
		});
	})
	.on('end', function end()
	{
		self._socket = false;
		console.error('wsc', 'Socket connection end received');

		self.reopenSocket();
	})
	.on('error', function error(err)
	{
		console.error('wsc', 'Socket error:', err);
	})
	.on('timeout', function ()
	{
		self._socket = false;
		console.error('wsc', 'Socket connection timeout');
	})
	.on('close', function ()
	{
		self._socket = false;
		console.error('wsc', 'Socket connection has been closed');
	})
	.on('offline', function ()
	{
		self._socket = false;
		console.error('wsc', 'Network connection is offline');
	})
	.on('online', function ()
	{
		self._socket = true;
		console.info('wsc', 'Network connection is online');
	})
	.on('reconnect', function ()
	{
		console.info('wsc', 'Socket reconnect attempt started');
	})
	.on('reconnect scheduled', function (opts)
	{
		self._socket = false;
		console.warn('wsc', 'Reconnecting in', opts.scheduled, 'ms');
		console.warn('wsc', 'This is attempt', opts.attempt, 'out of', opts.retries);
	})
	.on('reconnected', function (opts)
	{
		self._socket = true;
		console.success('wsc', 'Socket reconnected successfully after', opts.duration, 'ms');

		self.getLatestBlock();
		self.getPending();
		self.getStats(true);
	})
	.on('reconnect timeout', function (err, opts)
	{
		self._socket = false;
		console.error('wsc', 'Socket reconnect atempt took too long:', err.message);
	})
	.on('reconnect failed', function (err, opts)
	{
		self._socket = false;
		console.error('wsc', 'Socket reconnect failed:', err.message);
	});
}

// `end` is where Primus stops for good: the server closed the connection on purpose (VBC
// Stats does that to a socket whose hello did not arrive within 15 seconds, to a wrong secret
// and above its connection limit), or every reconnect attempt failed. The process used to
// stay up without a connection from then on, and the node stayed on the dashboard with its
// last block, looking stuck, until someone restarted the reporter. Open a new connection
// after a pause; the pause keeps a refused reporter from hammering the server.
Node.prototype.reopenSocket = function()
{
	var self = this;

	if( this._stopped || this._reopenTimer )
		return;

	console.warn('wsc', 'Opening a new connection in', SOCKET_REOPEN_DELAY / 1000, 's');

	this._reopenTimer = setTimeout(function ()
	{
		self._reopenTimer = null;

		// An attempt that was still under way when Primus gave up can come through later:
		// leave a socket alone that is connected or at its own reconnect attempts again.
		if( self._stopped || socket.readyState === Socket.OPEN || socket.recovery.reconnecting() )
			return;

		console.info('wsc', 'Opening a new socket connection');

		socket.open();
	}, SOCKET_REOPEN_DELAY);
}

Node.prototype.emit = function(message, payload)
{
	if(this._socket)
	{
		try {
			socket.emit(message, payload);
			console.sstats('wsc', 'Socket emited message:', chalk.reset.cyan(message));
			// console.success('wsc', payload);
		}
		catch (err) {
			console.error('wsc', 'Socket emit error:', err);
		}
	}
}

Node.prototype.getInfo = function(callback)
{
	var self = this;

	console.info('==>', 'Getting info');
	console.time('Got info');

	async.parallel({
		coinbase: function (cb)
		{
			// a node without a coinbase answers with an error
			rpc.call('eth_coinbase', [], function (err, coinbase)
			{
				cb(null, err ? "" : coinbase);
			});
		},
		node: function (cb)
		{
			rpc.call('web3_clientVersion', [], cb);
		},
		net: function (cb)
		{
			rpc.call('net_version', [], cb);
		},
		protocol: function (cb)
		{
			// Ovbc answers "65"; clients built on go-ethereum 1.10+ (and Gvbc) no longer have the method
			rpc.getProtocolVersion(function (err, protocol)
			{
				cb(null, err ? null : protocol);
			});
		}
	},
	function (err, results)
	{
		if (err)
		{
			console.error("Couldn't get version:", err.message);
		}
		else
		{
			self.info.coinbase = results.coinbase;
			self.info.node = results.node;
			self.info.net = results.net;
			self.info.protocol = results.protocol;

			console.timeEnd('Got info');
			console.info(self.info);
		}

		callback();
	});
}

Node.prototype.setInactive = function()
{
	this.stats.active = false;
	this.stats.peers = 0;
	this.stats.mining = false;
	this.stats.hashrate = 0;
	this._down++;

	this.setUptime();

	this.sendStatsUpdate(true);

	// Schedule an RPC reconnect
	this.reconnectRpc();

	return this;
}

Node.prototype.setUptime = function()
{
	this.stats.uptime = ((this._tries - this._down) / this._tries) * 100;
}

Node.prototype.formatBlock = function (block)
{
	if( !_.isNull(block) && !_.isUndefined(block) && !_.isUndefined(block.number) && block.number >= 0 && !_.isUndefined(block.difficulty) && !_.isUndefined(block.totalDifficulty) )
	{
		block.difficulty = block.difficulty.toString(10);
		block.totalDifficulty = block.totalDifficulty.toString(10);

		if( !_.isUndefined(block.logsBloom) )
		{
			delete block.logsBloom;
		}

		return block;
	}

	return false;
}

Node.prototype.getLatestBlock = function ()
{
	var self = this;

	if(this._rpc)
	{
		var timeString = 'Got block in' + chalk.reset.red('');
		console.time('==>', timeString);

		rpc.getBlock('latest', function(error, result) {
			self.validateLatestBlock(error, result, timeString);
		});
	}
}

Node.prototype.validateLatestBlock = function (error, result, timeString)
{
	console.timeEnd('==>', timeString);

	if( error )
	{
		console.error("xx>", "getLatestBlock couldn't fetch block...");
		console.error("xx>", error);

		return false;
	}

	var block = this.formatBlock(result);

	if(block === false)
	{
		console.error("xx>", "Got bad block:", chalk.reset.cyan(result));

		return false;
	}

	if( this.stats.block.number === block.number )
	{
		console.warn("==>", "Got same block:", chalk.reset.cyan(block.number));

		if( _.isEqual(JSON.stringify(this.stats.block), JSON.stringify(block)) )
			return false;

		console.stats(this.stats.block);
		console.stats(block);
		console.warn("Blocks are different... updating block");
	}

	console.sstats("==>", "Got block:", chalk.reset.red(block.number));

	this.stats.block = block;
	this.sendBlockUpdate();

	if(this.stats.block.number - this._lastBlock > 1)
	{
		var range = _.range( Math.max(this.stats.block.number - MAX_BLOCKS_HISTORY, this._lastBlock + 1), Math.max(this.stats.block.number, 0), 1 );

		if( this._latestQueue.idle() )
			this.getHistory({ list: range });
	}

	if(this.stats.block.number > this._lastBlock)
	{
		this._lastBlock = this.stats.block.number;
	}
}

Node.prototype.getStats = function(forced)
{
	var self = this;
	var now = _.now();
	var lastFetchAgo = now - this._lastFetch;
	this._lastFetch = now;

	if (this._socket)
		this._lastStats = JSON.stringify(this.stats);

	if (this._rpc && (lastFetchAgo >= UPDATE_INTERVAL || forced === true))
	{
		console.stats('==>', 'Getting stats')
		console.stats('   ', 'last update:', chalk.reset.cyan(lastFetchAgo));
		console.stats('   ', 'forced:', chalk.reset.cyan(forced === true));

		async.parallel({
			peers: function (callback)
			{
				rpc.getPeerCount(callback);
			},
			mining: function (callback)
			{
				rpc.getMining(callback);
			},
			hashrate: function (callback)
			{
				rpc.getHashrate(callback);
			},
			gasPrice: function (callback)
			{
				rpc.getGasPrice(callback);
			},
			syncing: function (callback)
			{
				rpc.getSyncing(callback);
			}
		},
		function (err, results)
		{
			self._tries++;

			if (err) {
				console.error('xx>', 'getStats error: ', err);

				self.setInactive();

				return false;
			}

			results.end = _.now();
			results.diff = results.end - self._lastFetch;

			console.sstats('==>', 'Got getStats results in', chalk.reset.cyan(results.diff, 'ms'));

			if(results.peers !== null)
			{
				self.stats.active = true;
				self.stats.peers = results.peers;
				self.stats.mining = results.mining;
				self.stats.hashrate = results.hashrate;
				self.stats.gasPrice = results.gasPrice.toString(10);

				if(results.syncing !== false) {
					var sync = results.syncing;

					var progress = sync.currentBlock - sync.startingBlock;
					var total = sync.highestBlock - sync.startingBlock;

					sync.progress = progress/total;

					self.stats.syncing = sync;
				} else {
					self.stats.syncing = false;
				}
			}
			else {
				self.setInactive();
			}

			self.setUptime();

			self.sendStatsUpdate(forced);
		});
	}
}

Node.prototype.getPending = function()
{
	var self = this;
	var now = _.now();

	if (this._rpc)
	{
		console.stats('==>', 'Getting Pending')

		rpc.getPendingTransactionCount(function (err, pending)
		{
			if (err) {
				console.error('xx>', 'getPending error: ', err);
				return false;
			}

			var results = {};
			results.end = _.now();
			results.diff = results.end - now;

			console.sstats('==>', 'Got', chalk.reset.red(pending) , chalk.reset.bold.green('pending tx'+ (pending === 1 ? '' : 's') + ' in'), chalk.reset.cyan(results.diff, 'ms'));

			self.stats.pending = pending;

			if(self._lastPending !== pending)
				self.sendPendingUpdate();

			self._lastPending = pending;
		});
	}
}

Node.prototype.getHistory = function (range)
{
	var self = this;

	var history = [];
	var interv = [];

	console.time('=H=', 'his', 'Got history in');

	if ( _.isUndefined(range) || range === null)
		interv = _.range(this.stats.block.number - 1, this.stats.block.number - MAX_HISTORY_UPDATE);

	if (!_.isUndefined(range.list))
		interv = range.list;

	console.stats('his', 'Getting history from', chalk.reset.cyan(interv[0]), 'to', chalk.reset.cyan(interv[interv.length - 1]));

	async.mapSeries(interv, function (number, callback)
	{
		rpc.getBlock(number, callback);
	},
	function (err, results)
	{
		if (err) {
			console.error('his', 'history fetch failed:', err);

			results = [];
		}
		else
		{
			for(var i=0; i < results.length; i++)
			{
				results[i] = self.formatBlock(results[i]);
			}
		}

		self.emit('history', {
			id: self.id,
			history: results.reverse()
		});

		console.timeEnd('=H=', 'his', 'Got history in');
	});
}

Node.prototype.changed = function ()
{
	var changed = ! _.isEqual( this._lastStats, JSON.stringify(this.stats) );

	return changed;
}

Node.prototype.prepareBlock = function ()
{
	return {
		id: this.id,
		block: this.stats.block
	};
}

Node.prototype.preparePending = function ()
{
	return {
		id: this.id,
		stats: {
			pending: this.stats.pending
		}
	};
}

Node.prototype.prepareStats = function ()
{
	return {
		id: this.id,
		stats: {
			active: this.stats.active,
			syncing: this.stats.syncing,
			mining: this.stats.mining,
			hashrate: this.stats.hashrate,
			peers: this.stats.peers,
			gasPrice: this.stats.gasPrice,
			uptime: this.stats.uptime
		}
	};
}

Node.prototype.sendBlockUpdate = function()
{
	this._lastBlockSentAt = _.now();
	console.stats("wsc", "Sending", chalk.reset.red("block"), chalk.bold.white("update"));
	this.emit('block', this.prepareBlock());
}

Node.prototype.sendPendingUpdate = function()
{
	console.stats("wsc", "Sending pending update");
	this.emit('pending', this.preparePending());
}

Node.prototype.sendStatsUpdate = function (force)
{
	if( this.changed() || force ) {
		console.stats("wsc", "Sending", chalk.reset.blue((force ? "forced" : "changed")), chalk.bold.white("update"));
		var stats = this.prepareStats();
		console.info(stats);
		this.emit('stats', stats);
		// this.emit('stats', this.prepareStats());
	}
}

Node.prototype.ping = function()
{
	// Primus queues what is written while disconnected and sends all of it on the next
	// connection: three hours without one would arrive as 3,600 pings at once.
	if( !this._socket )
		return;

	this._latency = _.now();
	socket.emit('node-ping', {
		id: this.id,
		clientTime: _.now()
	});
};

Node.prototype.setWatches = function()
{
	var self = this;

	this.setFilters();

	this.updateInterval = setInterval( function(){
		self.getStats();
	}, UPDATE_INTERVAL);

	if( !this.pingInterval )
	{
		this.pingInterval = setInterval( function(){
			self.ping();
		}, PING_INTERVAL);
	}

	// reconnectRpc() stops the filters with the sync watcher kept, and init() then comes back
	// here. Without stopping the previous watcher every reconnect adds one more, and each
	// sync start/stop is then handled once per watcher (as many filter pairs installed).
	if(this.syncWatch)
	{
		try
		{
			this.syncWatch.stopWatching();
		}
		catch (err)
		{
			console.error("Couldn't stop the previous sync watcher:", err);
		}
	}

	this.syncWatch = rpc.isSyncing(function(error, sync) {
		if(!error) {
			if(sync === true) {
				rpc.reset(true);
				console.info("SYNC STARTED:", sync);
			} else if(sync) {
				var synced = sync.currentBlock - sync.startingBlock;
				var total = sync.highestBlock - sync.startingBlock;
				sync.progress = synced/total;
				self.stats.syncing = sync;

				if(self._lastBlock !== sync.currentBlock) {
					self._latestQueue.push(sync.currentBlock);
				}
				console.info("SYNC UPDATE:", sync);
			} else {
				console.info("SYNC STOPPED:", sync);
				self.stats.syncing = false;
				self.setFilters();
			}
		} else {
			self.stats.syncing = false;
			self.setFilters();
			console.error("SYNC ERROR", error);
		}
	});
}

// A node that restarts forgets its filters and answers every poll with an error. When it
// is back before the next stats update notices the outage, nothing reinstalls them: the
// chain filter callback used to run with an undefined hash and asked for block "null"
// twice a second until the reporter itself was restarted. Go through the reconnect path,
// which stops the filters and installs fresh ones.
Node.prototype.filterFailed = function(name, err)
{
	if( !this._rpc )
		return;

	console.error("xx>", "The " + name + " filter failed, reinstalling filters:", err);

	this.reconnectRpc();
}

Node.prototype.setFilters = function()
{
	var self = this;

	this._latestQueue = async.queue(function (hash, callback)
	{
		var timeString = 'Got block ' + chalk.reset.red(hash) + chalk.reset.bold.white(' in') + chalk.reset.green('');

		console.time('==>', timeString);

		rpc.getBlock(hash, function (error, result)
		{
			self.validateLatestBlock(error, result, timeString);

			callback();
		});
	}, 1);

	this._latestQueue.drain = function()
	{
		console.sstats("Finished processing", 'latest', 'queue');

		self.getPending();
	}

	this._debouncedChain = debounce(function(hash) {
		console.stats('>>>', 'Debounced');
		self._latestQueue.push(hash);
	}, 120);

	this._debouncedPending = debounce(function() {
		self.getPending();
	}, 5);

	try {
		this.chainFilter = rpc.filter('latest');
		this.chainFilter.watch( function (err, hash)
		{
			if(err)
			{
				self.filterFailed('chain', err);

				return;
			}

			var now = _.now();
			var time = now - self._lastChainLog;
			self._lastChainLog = now;

			if(hash === null)
			{
				hash = 'latest';
			}

			console.stats('>>>', 'Chain Filter triggered: ', chalk.reset.red(hash), '- last trigger:', chalk.reset.cyan(time));

			if(time < self._chan_min_time)
			{
				self._chainDebouncer++;
				self._chain_debouncer_cnt++;

				if(self._chain_debouncer_cnt > 100)
				{
					self._chan_min_time = Math.max(self._chan_min_time + 1, 200);
					self._max_chain_debouncer = Math.max(self._max_chain_debouncer - 1, 5);
				}
			}
			else
			{
				if(time > 5000)
				{
					self._chan_min_time = 50;
					self._max_chain_debouncer = 20;
					self._chain_debouncer_cnt = 0;
				}
				// reset local chain debouncer
				self._chainDebouncer = 0;
			}

			if(self._chainDebouncer < self._max_chain_debouncer || now - self._lastBlockSentAt > 5000)
			{
				if(now - self._lastBlockSentAt > 5000)
				{
					self._lastBlockSentAt = now;
				}

				self._latestQueue.push(hash);
			}
			else
			{
				self._debouncedChain(hash);
			}
		});

		console.success("Installed chain filter");
	}
	catch (err)
	{
		this.chainFilter = false;

		console.error("Couldn't set up chain filter");
		console.error(err);
	}

	try {
		this.pendingFilter = rpc.filter('pending');
		this.pendingFilter.watch( function (err, hash)
		{
			if(err)
			{
				self.filterFailed('pending', err);

				return;
			}

			var now = _.now();
			var time = now - self._lastPendingLog;
			self._lastPendingLog = now;

			console.stats('>>>', 'Pending Filter triggered:', chalk.reset.red(hash), '- last trigger:', chalk.reset.cyan(time));

			if(time > 50)
			{
				self.getPending();
			}
			else
			{
				self._debouncedPending();
			}
		});

		console.success("Installed pending filter");
	}
	catch (err)
	{
		this.pendingFilter = false;

		console.error("Couldn't set up pending filter");
		console.error(err);
	}
}

Node.prototype.init = function()
{
	var self = this;
	var check = this._connectionCheck;

	// Fetch node info, then start the socket connection (the first time) and set filters
	this.getInfo(function ()
	{
		// the node went away again meanwhile: the next connection comes back here
		if( !self._rpc || self._stopped || check !== self._connectionCheck )
			return;

		self.startSocketConnection();
		self.setWatches();
	});
}

Node.prototype.stop = function()
{
	this._stopped = true;

	if(this._reopenTimer)
		clearTimeout(this._reopenTimer);

	if(this._connectionTimer)
		clearTimeout(this._connectionTimer);

	if(this._socket)
		socket.end();

	if(this.updateInterval)
		clearInterval(this.updateInterval);

	if(this.pingInterval)
		clearInterval(this.pingInterval);

	rpc.reset(false);
}

module.exports = Node;
